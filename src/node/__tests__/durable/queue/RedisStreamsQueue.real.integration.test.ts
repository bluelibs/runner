import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";
import { RedisStreamsQueue } from "../../../durable/queue/RedisStreamsQueue";
import type { QueueMessage } from "../../../durable/core/interfaces/queue";

const redisUrl =
  process.env.REAL_INFRASTRUCTURE_REDIS_URL ??
  process.env.DURABLE_TEST_REDIS_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

const job = {
  type: "execute",
  payload: { executionId: "execution" },
  maxAttempts: 3,
} as const;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describeWithRedis("durable: Redis Streams delivery (real integration)", () => {
  let redis: Redis;
  let stream: string;
  let queues: RedisStreamsQueue[];

  beforeEach(() => {
    redis = new Redis(redisUrl!);
    stream = `runner-test-stream:${randomUUID()}`;
    queues = [];
  });

  afterEach(async () => {
    try {
      await Promise.all(queues.map((queue) => queue.dispose()));
      await redis.del(stream);
    } finally {
      redis.disconnect();
    }
  });

  async function createQueue(logger?: { error: jest.Mock }) {
    const queue = new RedisStreamsQueue({
      url: redisUrl!,
      name: stream,
      visibilityTimeoutMs: 150,
      logger,
    });
    queues.push(queue);
    await queue.init();
    return queue;
  }

  it("reclaims a delivery left pending by a disconnected consumer", async () => {
    const producer = await createQueue();
    const id = await producer.enqueue(job);
    const abandoned = await createQueue();
    const received = createDeferred<void>();
    const release = createDeferred<void>();
    await abandoned.consume(async () => {
      received.resolve();
      await release.promise;
    });
    try {
      await received.promise;
      await abandoned.dispose();

      const replacement = await createQueue();
      const completed = createDeferred<QueueMessage>();
      await replacement.consume(async (message) => {
        await replacement.ack(message.id);
        completed.resolve(message);
      });
      await expect(completed.promise).resolves.toMatchObject({
        id,
        attempts: 2,
        reclaimed: true,
        ...job,
      });
      expect(await redis.xlen(stream)).toBe(0);
    } finally {
      release.resolve();
    }
  });

  it("retries at the same stream ID and drops a rejected delivery after settlement", async () => {
    const queue = await createQueue();
    const id = await queue.enqueue(job);
    const attempts: number[] = [];
    const completed = createDeferred<void>();
    await queue.consume(async (message) => {
      expect(message.id).toBe(id);
      attempts.push(message.attempts);
      if (message.attempts === 1) {
        await queue.nack(message.id);
      } else {
        await queue.nack(message.id, false);
        completed.resolve();
      }
    });
    await completed.promise;
    expect(attempts).toEqual([1, 2]);
    expect(await redis.xlen(stream)).toBe(0);
  });

  it("recreates a lost consumer group and processes new submissions without restarting the worker", async () => {
    const queue = await createQueue();
    const first = await queue.enqueue(job);
    const processedFirst = createDeferred<void>();
    const processedSecond = createDeferred<string>();
    await queue.consume(async (message) => {
      await queue.ack(message.id);
      if (message.id === first) processedFirst.resolve();
      else processedSecond.resolve(message.id);
    });
    await processedFirst.promise;
    expect(await redis.del(stream)).toBe(1);
    const second = await queue.enqueue(job);
    await expect(processedSecond.promise).resolves.toBe(second);
    expect(await redis.xlen(stream)).toBe(0);
  });

  it("keeps a long delivery owned while the consumer drains after cooldown", async () => {
    const owner = await createQueue();
    const competing = await createQueue();
    const id = await owner.enqueue(job);
    const received = createDeferred<void>();
    const release = createDeferred<void>();
    const completed = createDeferred<void>();
    const anotherHandler = jest.fn(async () => {});
    await owner.consume(async (message) => {
      received.resolve();
      await release.promise;
      await owner.ack(message.id);
      completed.resolve();
    });
    try {
      await received.promise;
      await owner.cancelConsumer();
      await competing.consume(anotherHandler);
      // Wait through at least one XAUTOCLAIM pass after the visibility timeout.
      await sleep(1_300);
      const pending = await redis.xpending(stream, "runner", id, id, 1);
      expect(pending).toEqual([
        [id, expect.any(String), expect.any(Number), 1],
      ]);
      expect(anotherHandler).not.toHaveBeenCalled();
      const ownerId = Array.isArray(pending[0]) ? pending[0][1] : undefined;
      release.resolve();
      await completed.promise;
      expect(await redis.xlen(stream)).toBe(0);
      await owner.dispose();
      expect(
        await redis.xinfo("CONSUMERS", stream, "runner"),
      ).not.toContainEqual(expect.arrayContaining(["name", ownerId]));
    } finally {
      release.resolve();
    }
  });

  it("prevents a stale handler from acknowledging after another consumer takes ownership", async () => {
    const owner = await createQueue();
    const id = await owner.enqueue(job);
    const received = createDeferred<void>();
    const release = createDeferred<void>();
    const completed = createDeferred<void>();
    await owner.consume(async (message) => {
      received.resolve();
      await release.promise;
      await owner.ack(message.id);
      completed.resolve();
    });
    try {
      await received.promise;
      await owner.cancelConsumer();
      await redis.xclaim(stream, "runner", "other-owner", 0, id, "JUSTID");
      release.resolve();
      await completed.promise;
      expect(await redis.xlen(stream)).toBe(1);
      expect(await redis.xpending(stream, "runner", id, id, 1)).toEqual([
        [id, "other-owner", expect.any(Number), 1],
      ]);
    } finally {
      release.resolve();
    }
  });

  it("discards an invalid entry and continues consuming", async () => {
    const logger = { error: jest.fn(async () => {}) };
    const queue = await createQueue(logger);
    await redis.xadd(stream, "*", "unexpected", "invalid envelope");
    await redis.xadd(stream, "*", "message", "invalid json");
    const id = await queue.enqueue(job);
    const completed = createDeferred<string>();
    await queue.consume(async (message) => {
      await queue.ack(message.id);
      completed.resolve(message.id);
    });
    await expect(completed.promise).resolves.toBe(id);
    expect(logger.error).toHaveBeenCalledWith(
      "Discarded invalid Redis Streams workflow message.",
      expect.any(Object),
    );
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(await redis.xlen(stream)).toBe(0);
  });
});
