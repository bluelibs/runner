import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  durableExecutionInvariantError,
  durableQueueNotInitializedError,
} from "../../../errors";
import { Logger } from "../../../models/Logger";
import { check, Match } from "../../../tools/check";
import {
  RabbitMQTransport,
  type RabbitMQTransportReconnectConfig,
} from "../../queue/rabbitmq/RabbitMQTransport";
import type { ConsumeMessage } from "../../queue/rabbitmq/RabbitMQTransport.types";
import type {
  IDurableQueue,
  MessageHandler,
  QueueMessage,
} from "../core/interfaces/queue";

const MAX_RABBITMQ_DELIVERY_BYTES = 64 * 1024;
const deliveryPayloadShape = Match.ObjectIncluding({
  executionId: Match.NonEmptyString,
});
const deliveryType = Match.OneOf("execute", "resume", "schedule");
const deliveryShape = Match.compile(
  Match.ObjectIncluding({
    id: Match.NonEmptyString,
    type: deliveryType,
    payload: deliveryPayloadShape,
    maxAttempts: Match.PositiveInteger,
    createdAt: String,
    signature: Match.Optional(Match.RegExp(/^[a-f0-9]{64}$/)),
  }),
);
type DispatchIdentity = Pick<
  QueueMessage<{ executionId: string }>,
  "id" | "type" | "payload" | "maxAttempts" | "createdAt"
>;

function signDelivery(
  key: string,
  queueName: string,
  delivery: DispatchIdentity,
): Buffer {
  const descriptor = JSON.stringify([
    "durable-dispatch-v1",
    queueName,
    delivery.id,
    delivery.type,
    delivery.payload.executionId,
    delivery.maxAttempts,
    delivery.createdAt.toISOString(),
  ]);
  return createHmac("sha256", key).update(descriptor).digest();
}

function signatureMatches(
  signature: string | undefined,
  expected: Buffer,
): boolean {
  return (
    signature !== undefined &&
    timingSafeEqual(Buffer.from(signature, "hex"), expected)
  );
}

export interface RabbitMQQueueConfig {
  url?: string;
  queueName?: string; // legacy
  queue?: {
    name?: string;
    quorum?: boolean;
    deadLetter?:
      | string
      | {
          queue?: string;
          exchange?: string;
          routingKey?: string;
        };
    messageTtl?: number;
    durable?: boolean;
    assert?: "active" | "passive";
    arguments?: Record<string, unknown>;
  };
  prefetch?: number;
  publishOptions?: Record<string, unknown>;
  publishConfirm?: boolean;
  /** Shared producer/worker signing key. Required to authorize workflow failure on delivery exhaustion. */
  deliverySigningKey?: string;
  /** Consumer-owned retry limit for unsigned deliveries. Defaults to three. */
  unsignedDeliveryMaxAttempts?: number;
  reconnect?: RabbitMQTransportReconnectConfig;
  logger?: Pick<Logger, "error">;
}

export class RabbitMQQueue implements IDurableQueue {
  readonly canFailExecutionOnExhaustion: boolean;

  private readonly queueName: string;
  private readonly deliverySigningKey: string | undefined;
  private readonly unsignedDeliveryMaxAttempts: number;
  private readonly transport: RabbitMQTransport<QueueMessage<unknown>>;
  private readonly attemptsByMessageId = new Map<string, number>();

  constructor(config: RabbitMQQueueConfig) {
    this.queueName =
      config.queue?.name ?? config.queueName ?? "durable_executions";
    this.deliverySigningKey = config.deliverySigningKey;
    this.canFailExecutionOnExhaustion = this.deliverySigningKey !== undefined;
    if (
      this.deliverySigningKey !== undefined &&
      Buffer.byteLength(this.deliverySigningKey) < 32
    ) {
      durableExecutionInvariantError.throw({
        message:
          "Durable RabbitMQ delivery signing keys require at least 32 bytes.",
      });
    }
    this.unsignedDeliveryMaxAttempts = check(
      config.unsignedDeliveryMaxAttempts ?? 3,
      Match.PositiveInteger,
    );
    const logger =
      config.logger ??
      new Logger({
        printThreshold: "error",
        printStrategy: "pretty",
        bufferLogs: false,
      }).with({ source: "durable.rabbitmq.queue" });

    this.transport = new RabbitMQTransport<QueueMessage<unknown>>({
      url: config.url,
      prefetch: config.prefetch,
      queue: {
        name: this.queueName,
        quorum: config.queue?.quorum ?? true,
        deadLetter: config.queue?.deadLetter,
        messageTtl: config.queue?.messageTtl,
        durable: config.queue?.durable,
        assert: config.queue?.assert,
        arguments: config.queue?.arguments,
      },
      publishOptions: config.publishOptions,
      publishConfirm: config.publishConfirm,
      reconnect: config.reconnect,
      logger,
      parseFailureLogMessage:
        "RabbitMQQueue failed to parse incoming message; nacking without requeue.",
      handlerFailureLogMessage:
        "RabbitMQQueue handler threw; leaving ack/nack to consumer.",
      decode: (message) => this.decode(message),
      resolveMessageId: (message) => message.id,
      throwNotInitialized: () => durableQueueNotInitializedError.throw(),
      onDisconnect: () => this.attemptsByMessageId.clear(),
    });
  }

  private decode(message: ConsumeMessage): QueueMessage<unknown> | null {
    if (message.content.length > MAX_RABBITMQ_DELIVERY_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(message.content.toString());
    if (!deliveryShape.test(parsed)) {
      return null;
    }
    const createdAt = new Date(parsed.createdAt);
    if (!Number.isFinite(createdAt.getTime())) {
      return null;
    }

    const delivery: DispatchIdentity = {
      id: parsed.id,
      type: parsed.type,
      payload: { executionId: parsed.payload.executionId },
      maxAttempts: parsed.maxAttempts,
      createdAt,
    };
    const key = this.deliverySigningKey;
    if (
      key &&
      !signatureMatches(
        parsed.signature,
        signDelivery(key, this.queueName, delivery),
      )
    ) {
      return null;
    }

    const reclaimed = message.fields?.redelivered === true;
    const deliveryCount = message.properties?.headers?.["x-delivery-count"];
    // An initial delivery can include publisher-supplied headers. Only use
    // broker counts on a delivery that the broker actually redelivered.
    const brokerAttempts =
      reclaimed &&
      typeof deliveryCount === "number" &&
      Number.isSafeInteger(deliveryCount) &&
      deliveryCount > 0
        ? deliveryCount
        : 0;
    const currentAttempts = this.attemptsByMessageId.get(delivery.id) ?? 0;
    const attempts = Math.max(currentAttempts, brokerAttempts) + 1;
    this.attemptsByMessageId.set(delivery.id, attempts);

    return {
      ...delivery,
      attempts,
      reclaimed: reclaimed ? true : undefined,
      maxAttempts: key
        ? delivery.maxAttempts
        : this.unsignedDeliveryMaxAttempts,
    };
  }

  async init(): Promise<void> {
    await this.transport.init();
  }

  async enqueue<T>(
    message: Omit<QueueMessage<T>, "id" | "createdAt" | "attempts">,
  ): Promise<string> {
    const id = randomUUID();
    const { executionId } = check(message.payload, deliveryPayloadShape);
    const fullMessage: DispatchIdentity = {
      id,
      type: check(message.type, deliveryType),
      payload: { executionId },
      maxAttempts: check(message.maxAttempts, Match.PositiveInteger),
      createdAt: new Date(),
    };
    const key = this.deliverySigningKey;
    const wireMessage = {
      ...fullMessage,
      attempts: 0,
      ...(key
        ? {
            signature: signDelivery(key, this.queueName, fullMessage).toString(
              "hex",
            ),
          }
        : {}),
    };
    const content = Buffer.from(JSON.stringify(wireMessage));
    if (content.length > MAX_RABBITMQ_DELIVERY_BYTES) {
      durableExecutionInvariantError.throw({
        message: "Durable RabbitMQ delivery exceeds its envelope size limit.",
      });
    }
    await this.transport.publish(content);
    return id;
  }

  async consume<T>(handler: MessageHandler<T>): Promise<void> {
    await this.transport.consume(async (message) =>
      handler(message as QueueMessage<T>),
    );
  }

  async ack(messageId: string): Promise<void> {
    this.attemptsByMessageId.delete(messageId);
    await this.transport.ack(messageId);
  }

  async nack(messageId: string, requeue: boolean = true): Promise<void> {
    if (!requeue) {
      this.attemptsByMessageId.delete(messageId);
    }
    await this.transport.nack(messageId, requeue);
  }

  /**
   * Cancels the active consumer registration while leaving the queue intact.
   */
  async cancelConsumer(): Promise<void> {
    this.attemptsByMessageId.clear();
    await this.transport.cancelConsumer();
  }

  async dispose(): Promise<void> {
    this.attemptsByMessageId.clear();
    await this.transport.dispose();
  }
}
