import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  durableExecutionInvariantError,
  durableQueueNotInitializedError,
} from "../../../errors";
import { Logger, type ILogInfo } from "../../../models/Logger";
import { check, Match } from "../../../tools/check";
import type {
  IDurableQueue,
  MessageHandler,
  QueueMessage,
} from "../core/interfaces/queue";
import {
  consumerGroup,
  decodeMessage,
  firstStreamId,
  openStreamsClient,
  readStreamEntry,
  removeEmptyConsumer,
  updateDelivery,
  type DeliveryOperation,
  type RedisStreamsClient,
  type StreamConsumer,
  type StreamEntry,
} from "./redisStreamsProtocol";

/** Redis connection and delivery settings for a Runner-owned stream. */
export interface RedisStreamsQueueConfig {
  /** Redis connection URL. Streams delivery requires Redis 6.2 or later. */
  url: string;
  /** Exclusive stream key. Defaults to `durable_executions`. */
  name?: string;
  /** Positive integer milliseconds before an idle delivery can be reclaimed. Defaults to 30000. */
  visibilityTimeoutMs?: number;
  /** Receives transport and poison-message errors. */
  logger?: Pick<Logger, "error">;
}

interface Delivery {
  id: string;
  consumer: string;
  client: RedisStreamsClient;
  state: "active" | "settling" | "done";
}

const readBlockMs = 1000;

/** At-least-once workflow dispatch using a Redis stream and one consumer group. */
export class RedisStreamsQueue implements IDurableQueue {
  private readonly stream: string;
  private readonly visibilityTimeoutMs: number;
  private readonly logger: Pick<Logger, "error">;
  private readonly delivery = new AsyncLocalStorage<Delivery>();
  private readonly retiredConsumers = new Set<string>();
  private client?: RedisStreamsClient;
  private opening?: Promise<RedisStreamsClient>;
  private consumer?: StreamConsumer;

  constructor(private readonly config: RedisStreamsQueueConfig) {
    check(config.url, Match.NonEmptyString);
    check(config.name, Match.Optional(Match.NonEmptyString));
    check(
      config.visibilityTimeoutMs,
      Match.Optional(
        Match.Range({ min: 1, max: Number.MAX_SAFE_INTEGER, integer: true }),
      ),
    );
    this.stream = config.name ?? "durable_executions";
    this.visibilityTimeoutMs = config.visibilityTimeoutMs ?? 30_000;
    this.logger =
      config.logger ??
      new Logger({
        printThreshold: "error",
        printStrategy: "pretty",
        bufferLogs: false,
      }).with({ source: "durable.redis-streams.queue" });
  }

  async init(): Promise<void> {
    if (this.client) return;
    const opening = (this.opening ??= openStreamsClient(
      this.config.url,
      this.stream,
    ));
    try {
      const client = await opening;
      if (this.opening === opening) this.client = client;
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }

  async enqueue<T>({
    type,
    payload,
    maxAttempts,
  }: Omit<QueueMessage<T>, "id" | "createdAt" | "attempts">): Promise<string> {
    return this.requireClient().xadd(
      this.stream,
      "*",
      "message",
      JSON.stringify({ type, payload, maxAttempts, createdAt: Date.now() }),
    );
  }

  async consume<T>(handler: MessageHandler<T>): Promise<void> {
    const client = this.requireClient();
    if (this.consumer) {
      durableExecutionInvariantError.throw({
        message: "RedisStreamsQueue already has an active consumer.",
      });
    }
    const consumer = {
      id: randomUUID(),
      reader: client.duplicate({ autoResendUnfulfilledCommands: false }),
      cursor: firstStreamId,
    };
    this.consumer = consumer;
    void this.runConsumer(consumer, handler);
  }

  async cancelConsumer(): Promise<void> {
    const consumer = this.consumer;
    this.consumer = undefined;
    if (!consumer) return;
    consumer.reader.disconnect();
    this.retiredConsumers.add(consumer.id);
    await this.cleanupConsumers(this.requireClient());
  }

  async dispose(): Promise<void> {
    const opening = this.opening;
    this.opening = undefined;
    await this.cancelConsumer();
    const client = this.client;
    this.client = undefined;
    if (client) {
      await this.cleanupConsumers(client);
      client.disconnect();
      this.retiredConsumers.clear();
    }
    await opening?.then(
      (client) => client.disconnect(),
      () => undefined,
    );
  }

  private async cleanupConsumers(client: RedisStreamsClient): Promise<void> {
    for (const id of this.retiredConsumers) {
      try {
        if (
          await client.eval(
            removeEmptyConsumer,
            1,
            this.stream,
            consumerGroup,
            id,
          )
        ) {
          this.retiredConsumers.delete(id);
        }
      } catch (error) {
        await this.report("Redis Streams consumer cleanup failed.", { error });
      }
    }
  }

  async ack(messageId: string): Promise<void> {
    await this.settle(messageId, "settle");
  }

  async nack(messageId: string, requeue = true): Promise<void> {
    await this.settle(messageId, requeue ? "retry" : "settle");
  }

  private async settle(
    messageId: string,
    operation: "retry" | "settle",
  ): Promise<void> {
    const delivery = this.delivery.getStore();
    if (!delivery || delivery.id !== messageId) {
      return durableExecutionInvariantError.throw({
        message:
          "Redis Streams messages must be settled from their delivery handler.",
      });
    }
    if (delivery.state !== "active") return;
    delivery.state = "settling";
    try {
      await this.update(delivery, operation);
      delivery.state = "done";
    } catch (error) {
      delivery.state = "active";
      throw error;
    }
  }

  private async runConsumer<T>(
    consumer: StreamConsumer,
    handler: MessageHandler<T>,
  ): Promise<void> {
    while (this.consumer === consumer) {
      try {
        const entry = await readStreamEntry(
          this.stream,
          consumer,
          this.visibilityTimeoutMs,
          readBlockMs,
          () => this.consumer === consumer,
        );
        if (this.consumer === consumer && entry)
          await this.deliver(consumer, entry, handler);
      } catch (error) {
        if (this.consumer !== consumer) return;
        await this.report("Redis Streams delivery failed.", { error });
        await sleep(readBlockMs, undefined, { ref: false });
      }
    }
  }

  private async deliver<T>(
    consumer: StreamConsumer,
    entry: StreamEntry,
    handler: MessageHandler<T>,
  ): Promise<void> {
    const delivery: Delivery = {
      id: entry[0],
      consumer: consumer.id,
      client: this.requireClient(),
      state: "active",
    };
    const attempts = await this.update(delivery, "attempts");
    if (!attempts || this.consumer !== consumer) return;
    let message: QueueMessage;
    try {
      message = decodeMessage(entry, attempts);
    } catch {
      await this.update(delivery, "settle");
      // Parse and validation errors can contain fragments of the message body.
      await this.report("Discarded invalid Redis Streams workflow message.", {
        data: { messageId: delivery.id },
      });
      return;
    }
    const heartbeat = new AbortController();
    void this.heartbeat(delivery, heartbeat.signal);
    try {
      await this.delivery.run(delivery, () =>
        handler(message as QueueMessage<T>),
      );
    } finally {
      delivery.state = "done";
      heartbeat.abort();
    }
  }

  private async heartbeat(
    delivery: Delivery,
    signal: AbortSignal,
  ): Promise<void> {
    const interval = Math.max(
      1,
      Math.min(30_000, Math.floor(this.visibilityTimeoutMs / 3)),
    );
    while (!signal.aborted) {
      try {
        await sleep(interval, undefined, { ref: false, signal });
      } catch {
        return;
      }
      if (delivery.state === "done" || this.client !== delivery.client) return;
      if (delivery.state === "settling") continue;
      try {
        if (!(await this.update(delivery, "heartbeat"))) return;
      } catch (error) {
        await this.report("Redis Streams delivery heartbeat failed.", {
          error,
        });
      }
    }
  }

  private update(
    delivery: Delivery,
    operation: DeliveryOperation,
  ): Promise<number> {
    return delivery.client.eval(
      updateDelivery,
      1,
      this.stream,
      consumerGroup,
      delivery.id,
      delivery.consumer,
      operation,
      this.visibilityTimeoutMs,
    );
  }

  private requireClient(): RedisStreamsClient {
    return this.client ?? durableQueueNotInitializedError.throw();
  }

  private async report(message: string, details: ILogInfo): Promise<void> {
    try {
      await this.logger.error(message, details);
    } catch {
      // Logging must not stop the consumer from reclaiming deliveries.
    }
  }
}
