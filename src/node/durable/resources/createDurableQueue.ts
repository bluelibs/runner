import { durableExecutionInvariantError } from "../../../errors";
import type { Logger } from "../../../models/Logger";
import { check, Match } from "../../../tools/check";
import type { IDurableQueue } from "../core/interfaces/queue";
import { RabbitMQQueue } from "../queue/RabbitMQQueue";
import { RedisStreamsQueue } from "../queue/RedisStreamsQueue";
import type { DurableIsolation } from "./isolation";

/** Controls transport creation and worker registration in a durable workflow preset. */
export interface WorkflowQueueOptions {
  /** Set to false to disable the transport and run workflow attempts locally. */
  enabled?: boolean;
  /** Set to true on replicas that should run queued workflow work. */
  consume?: boolean;
  /** Queue or stream name. Defaults to the resource's workflow namespace. */
  name?: string;
}

/** RabbitMQ transport settings used by the Redis and PostgreSQL workflow presets. */
export interface RabbitMQWorkflowQueueConfig extends WorkflowQueueOptions {
  /** Selects RabbitMQ. This is the default for queue configurations without a transport. */
  transport?: "rabbitmq";
  /** RabbitMQ connection URL. */
  url: string;
  /** Optional dead-letter queue name. */
  deadLetter?: string;
  /** Enables a RabbitMQ quorum queue. */
  quorum?: boolean;
  /** Optional expiration in milliseconds for RabbitMQ messages. */
  messageTtl?: number;
  /** Maximum number of unacknowledged RabbitMQ deliveries for this worker. */
  prefetch?: number;
  /** Shared signing key (at least 32 bytes) used by all producers and consumers of this queue. */
  deliverySigningKey?: string;
}

/** Redis Streams transport settings for the Redis workflow preset. */
export interface RedisStreamsWorkflowQueueConfig extends WorkflowQueueOptions {
  /** Selects the Redis Streams transport. */
  transport: "redis-streams";
  /** Redis connection URL. Defaults to the store URL in the Redis preset. */
  url?: string;
  /** Positive integer milliseconds before an idle delivery can be reclaimed. Defaults to 30000. */
  visibilityTimeoutMs?: number;
}

/** Transport settings for a PostgreSQL workflow. Redis Streams requires its own URL. */
export type PostgresWorkflowQueueConfig =
  | RabbitMQWorkflowQueueConfig
  | (RedisStreamsWorkflowQueueConfig & { url: string });

/** Transport settings for a Redis workflow. */
export type RedisWorkflowQueueConfig =
  | RabbitMQWorkflowQueueConfig
  | RedisStreamsWorkflowQueueConfig;

export function createDurableQueue(
  config: RedisWorkflowQueueConfig | undefined,
  isolation: DurableIsolation,
  logger: Logger,
  redisUrl?: string,
  unsignedDeliveryMaxAttempts?: number,
): IDurableQueue | undefined {
  if (!config || config.enabled === false) return undefined;
  check(
    config.transport,
    Match.Optional(Match.OneOf("rabbitmq", "redis-streams")),
  );
  if (config.transport === "redis-streams") {
    const url = config.url ?? redisUrl;
    if (!url) {
      return durableExecutionInvariantError.throw({
        message: "Redis Streams workflow queues require a Redis URL.",
      });
    }
    return new RedisStreamsQueue({
      url,
      name: isolation.queueName,
      visibilityTimeoutMs: config.visibilityTimeoutMs,
      logger,
    });
  }
  return new RabbitMQQueue({
    url: config.url,
    prefetch: config.prefetch,
    deliverySigningKey: config.deliverySigningKey,
    unsignedDeliveryMaxAttempts,
    queue: {
      name: isolation.queueName,
      quorum: config.quorum,
      deadLetter: config.deadLetter ?? isolation.deadLetterQueueName,
      messageTtl: config.messageTtl,
    },
  });
}
