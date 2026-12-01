import { randomUUID } from "node:crypto";
import { durableQueueNotInitializedError } from "../../../errors";
import { Logger } from "../../../models/Logger";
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
  reconnect?: RabbitMQTransportReconnectConfig;
  logger?: Pick<Logger, "error">;
}

export class RabbitMQQueue implements IDurableQueue {
  private readonly queueName: string;
  private readonly transport: RabbitMQTransport<QueueMessage<unknown>>;
  private readonly attemptsByMessageId = new Map<string, number>();

  constructor(config: RabbitMQQueueConfig) {
    this.queueName =
      config.queue?.name ?? config.queueName ?? "durable_executions";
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
    const parsed = JSON.parse(message.content.toString()) as Partial<
      QueueMessage<unknown>
    >;
    if (!parsed || typeof parsed.id !== "string") {
      return null;
    }
    const parsedAttempts =
      typeof parsed.attempts === "number" ? parsed.attempts : 0;
    const headerAttempts = this.getDeliveryAttemptsFromHeaders(message);
    const currentAttempts = this.attemptsByMessageId.get(parsed.id);
    const nextAttempts =
      Math.max(currentAttempts ?? 0, parsedAttempts, headerAttempts ?? 0) + 1;
    this.attemptsByMessageId.set(parsed.id, nextAttempts);

    return {
      ...parsed,
      attempts: nextAttempts,
      reclaimed:
        message.fields?.redelivered === true || (headerAttempts ?? 0) > 0
          ? true
          : undefined,
    } as QueueMessage<unknown>;
  }

  private getDeliveryAttemptsFromHeaders(
    message: ConsumeMessage,
  ): number | undefined {
    const deliveryCount = message.properties?.headers?.["x-delivery-count"];
    if (typeof deliveryCount === "number" && Number.isFinite(deliveryCount)) {
      return deliveryCount;
    }
    return undefined;
  }

  async init(): Promise<void> {
    await this.transport.init();
  }

  async enqueue<T>(
    message: Omit<QueueMessage<T>, "id" | "createdAt" | "attempts">,
  ): Promise<string> {
    const id = randomUUID();
    const fullMessage: QueueMessage<T> = {
      ...message,
      id,
      createdAt: new Date(),
      attempts: 0,
    };

    await this.transport.publish(Buffer.from(JSON.stringify(fullMessage)));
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
