import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  durableExecutionInvariantError,
  durableQueueNotInitializedError,
} from "../../../errors";
import { Logger } from "../../../models/Logger";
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
  updateDelivery,
  type DeliveryOperation,
  type RedisStreamsClient,
  type StreamEntry,
} from "./redisStreamsProtocol";

/** Redis connection and delivery settings for a Runner-owned stream. */
export interface RedisStreamsQueueConfig {
  /** Redis connection URL. Streams delivery requires Redis 6.2 or later. */
  url: string;
  /** Exclusive stream key. Defaults to `durable_executions`. */
  name?: string;
  /** Time in milliseconds before a delivery without a heartbeat can be reclaimed. Defaults to 30000. */
  visibilityTimeoutMs?: number;
  /** Receives transport and poison-message errors. */
  logger?: Pick<Logger, "error">;
}

interface Consumer {
  id: string;
  reader: RedisStreamsClient;
  cursor: string;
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
  private client?: RedisStreamsClient;
  private opening?: Promise<RedisStreamsClient>;
  private consumer?: Consumer;

  constructor(private readonly config: RedisStreamsQueueConfig) {
    check(config.url, Match.NonEmptyString);
    check(config.name, Match.Optional(Match.NonEmptyString));
    check(config.visibilityTimeoutMs, Match.Optional(Match.PositiveInteger));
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
    consumer?.reader.disconnect();
  }

  async dispose(): Promise<void> {
    const opening = this.opening;
    this.opening = undefined;
    await this.cancelConsumer();
    this.client?.disconnect();
    this.client = undefined;
    await opening?.then(
      (client) => client.disconnect(),
      () => undefined,
    );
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
    consumer: Consumer,
    handler: MessageHandler<T>,
  ): Promise<void> {
    while (this.consumer === consumer) {
      try {
        const entry = await this.read(consumer);
        if (this.consumer === consumer && entry)
          await this.deliver(consumer, entry, handler);
      } catch (error) {
        if (this.consumer !== consumer) return;
        await this.report("Redis Streams delivery failed.", error);
        await sleep(readBlockMs, undefined, { ref: false });
      }
    }
  }

  private async read(consumer: Consumer): Promise<StreamEntry | undefined> {
    const [cursor, claimed] = await consumer.reader.xautoclaim(
      this.stream,
      consumerGroup,
      consumer.id,
      this.visibilityTimeoutMs,
      consumer.cursor,
      "COUNT",
      1,
    );
    consumer.cursor = cursor;
    if (claimed.length) return claimed[0];
    if (this.consumer !== consumer) return undefined;
    const streams = await consumer.reader.xreadgroup(
      "GROUP",
      consumerGroup,
      consumer.id,
      "COUNT",
      1,
      "BLOCK",
      readBlockMs,
      "STREAMS",
      this.stream,
      ">",
    );
    return streams?.[0]?.[1][0];
  }

  private async deliver<T>(
    consumer: Consumer,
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
    } catch (error) {
      await this.update(delivery, "settle");
      await this.report(
        "Discarded invalid Redis Streams workflow message.",
        error,
      );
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
        await this.report("Redis Streams delivery heartbeat failed.", error);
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

  private async report(message: string, error: unknown): Promise<void> {
    try {
      await this.logger.error(message, { error });
    } catch {
      // Logging must not stop the consumer from reclaiming deliveries.
    }
  }
}
