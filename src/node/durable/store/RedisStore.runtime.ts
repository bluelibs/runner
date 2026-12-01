import { Serializer } from "../../../serializer";
import { durableStoreShapeError } from "../../../errors";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DurableExecutionOwnership } from "../core/interfaces/ownership";
import { ownershipRedisClient } from "./RedisStore.ownership";

export interface RedisPipeline {
  get(key: string): RedisPipeline;
  hget(hash: string, key: string): RedisPipeline;
  exec(): Promise<Array<[unknown, unknown]> | null>;
}

export interface RedisClient {
  set(...args: unknown[]): Promise<unknown>;
  get(...args: unknown[]): Promise<unknown>;
  sscan(...args: unknown[]): Promise<unknown>;
  sadd(...args: unknown[]): Promise<unknown>;
  srem(...args: unknown[]): Promise<unknown>;
  keys?(...args: unknown[]): Promise<unknown>;
  pipeline(): RedisPipeline;
  hset(...args: unknown[]): Promise<unknown>;
  hget(...args: unknown[]): Promise<unknown>;
  hdel(...args: unknown[]): Promise<unknown>;
  hgetall(...args: unknown[]): Promise<unknown>;
  hscan?(...args: unknown[]): Promise<unknown>;
  zadd(...args: unknown[]): Promise<unknown>;
  zrangebyscore(...args: unknown[]): Promise<unknown>;
  zrem(...args: unknown[]): Promise<unknown>;
  eval(
    script: string,
    numberOfKeys: number,
    ...args: unknown[]
  ): Promise<unknown>;
  evalsha?(
    sha: string,
    numberOfKeys: number,
    ...args: unknown[]
  ): Promise<unknown>;
  quit(...args: unknown[]): Promise<unknown>;
}

export interface RedisStoreConfig {
  prefix?: string;
  redis?: RedisClient | string;
  disposeProvidedClient?: boolean;
  /**
   * Serializer used for durable Redis payloads.
   *
   * Defaults to Runner's standard serializer when omitted.
   */
  serializer?: Serializer;
}

export class RedisStoreRuntime {
  private readonly ownership =
    new AsyncLocalStorage<DurableExecutionOwnership>();
  readonly redis: RedisClient;

  constructor(
    redis: RedisClient,
    readonly prefix: string,
    readonly ownsRedisClient: boolean,
    readonly serializer: Serializer = new Serializer(),
  ) {
    this.redis = ownershipRedisClient(
      redis,
      () => this.ownership.getStore(),
      (executionId) => this.lockKey(`execution:${executionId}`),
    );
  }

  withOwnership<T>(owner: DurableExecutionOwnership, operation: () => T): T {
    return this.ownership.run(owner, operation);
  }

  withoutOwnership<T>(operation: () => T): T {
    return this.ownership.exit(operation);
  }

  k(key: string): string {
    return `${this.prefix}${key}`;
  }

  encodeKeyPart(value: string): string {
    return encodeURIComponent(value);
  }

  parseRedisString(value: unknown): string | null {
    return typeof value === "string" ? value : null;
  }

  assertEvalResultNotError(value: unknown): void {
    if (typeof value === "string" && value.startsWith("__error__:")) {
      durableStoreShapeError.throw({
        message: value.slice("__error__:".length),
      });
    }
  }

  parseHashValues<T>(data: unknown): T[] {
    if (typeof data !== "object" || data === null) return [];

    return Object.values(data as Record<string, unknown>)
      .filter((value): value is string => typeof value === "string")
      .map((value) => this.serializer.parse(value) as T);
  }

  private parseScanResponse(value: unknown): [string, string[]] | null {
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [cursor, keys] = value;
    if (typeof cursor !== "string") return null;
    if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string")) {
      return null;
    }
    return [cursor, keys];
  }

  private expectScanResponse(
    value: unknown,
    operation: "SCAN" | "SSCAN",
  ): [string, string[]] {
    const parsed = this.parseScanResponse(value);
    if (parsed === null) {
      durableStoreShapeError.throw({
        message: `Unexpected Redis ${operation} response shape`,
      });
    }
    return parsed as [string, string[]];
  }

  /** SSCAN may repeat members across pages, so results are deduped. */
  async scanSetMembers(setKey: string): Promise<string[]> {
    const members = new Set<string>();
    let cursor = "0";
    do {
      const [nextCursor, scannedMembers] = this.expectScanResponse(
        await this.redis.sscan(setKey, cursor, "COUNT", 100),
        "SSCAN",
      );
      cursor = nextCursor;
      scannedMembers.forEach((member) => members.add(member));
    } while (cursor !== "0");
    return [...members];
  }

  allExecutionsKey(): string {
    return this.k("all_executions");
  }

  activeExecutionsKey(): string {
    return this.k("active_executions");
  }

  stuckExecutionsKey(): string {
    return this.k("stuck_executions");
  }

  stepBucketKey(executionId: string): string {
    return this.k(`steps:${executionId}`);
  }

  auditBucketKey(executionId: string): string {
    return this.k(`audit:${executionId}`);
  }

  signalKey(executionId: string, signalId: string): string {
    return this.k(`signal:${executionId}:${this.encodeKeyPart(signalId)}`);
  }

  signalIdsKey(executionId: string): string {
    return this.k(`signal_ids:${executionId}`);
  }

  signalWaiterOrderKey(executionId: string, signalId: string): string {
    return this.k(
      `signal_waiters:${executionId}:${this.encodeKeyPart(signalId)}:order`,
    );
  }

  signalWaiterPayloadKey(executionId: string, signalId: string): string {
    return this.k(
      `signal_waiters:${executionId}:${this.encodeKeyPart(signalId)}:payloads`,
    );
  }

  signalWaiterStepKey(executionId: string, signalId: string): string {
    return this.k(
      `signal_waiters:${executionId}:${this.encodeKeyPart(signalId)}:steps`,
    );
  }

  executionWaiterKey(targetExecutionId: string): string {
    return this.k(`execution_waiters:${this.encodeKeyPart(targetExecutionId)}`);
  }

  timersKey(): string {
    return this.k("timers");
  }

  timersScheduleKey(): string {
    return this.k("timers_schedule");
  }

  schedulesKey(): string {
    return this.k("schedules");
  }

  timerClaimKey(timerId: string): string {
    return this.k(`timer:claim:${timerId}`);
  }

  executionKey(executionId: string): string {
    return this.k(`exec:${executionId}`);
  }

  workflowStateKey(executionId: string): string {
    return this.k(`workflow_state:${executionId}`);
  }

  idempotencyKey(workflowKey: string, idempotencyKey: string): string {
    return this.k(
      `idem:${this.encodeKeyPart(workflowKey)}:${this.encodeKeyPart(idempotencyKey)}`,
    );
  }

  lockKey(resource: string): string {
    return this.k(`lock:${resource}`);
  }
}
