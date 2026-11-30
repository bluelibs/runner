import { setTimeout as sleep } from "node:timers/promises";
import { Logger } from "../../../../models/Logger";
import { RedisStreamsQueue } from "../../../durable/queue/RedisStreamsQueue";
import type { StreamEntry } from "../../../durable/queue/redisStreamsProtocol";
import { createIORedisClient } from "../../../durable/optionalDeps/ioredis";
import { createDurableQueue } from "../../../durable/resources/createDurableQueue";
import { deriveDurableIsolation } from "../../../durable/resources/isolation";

jest.mock("../../../durable/optionalDeps/ioredis");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const entry: StreamEntry = [
  "11-0",
  [
    "message",
    JSON.stringify({
      type: "execute",
      payload: { executionId: "execution" },
      maxAttempts: 3,
      createdAt: 1000,
    }),
  ],
];

function setup() {
  const nextIdleRead = deferred<null>();
  const reader = {
    xautoclaim: jest.fn(
      async (): Promise<[string, StreamEntry[]]> => ["0-0", []],
    ),
    xreadgroup: jest.fn(
      (): Promise<Array<[string, StreamEntry[]]> | null> =>
        nextIdleRead.promise,
    ),
    disconnect: jest.fn(() => nextIdleRead.resolve(null)),
  };
  const client = {
    xgroup: jest.fn(async (): Promise<unknown> => "OK"),
    xautoclaim: jest.fn(async (): Promise<unknown> => ["0-0", []]),
    duplicate: jest.fn(() => reader),
    disconnect: jest.fn(),
    xadd: jest.fn(async () => "11-0"),
    eval: jest.fn(
      async (_script: string, _keys: number, ..._options: unknown[]) => 1,
    ),
  };
  jest.mocked(createIORedisClient).mockReturnValue(client);
  const logger = { error: jest.fn(async () => {}) };
  const queue = new RedisStreamsQueue({
    url: "redis://localhost",
    visibilityTimeoutMs: 30,
    logger,
  });
  return { queue, reader, client, logger };
}

beforeEach(() => jest.clearAllMocks());

it("shares concurrent initialization and refuses work before opening", async () => {
  const { queue, client } = setup();
  const job = { type: "execute", payload: {}, maxAttempts: 3 } as const;
  await expect(queue.enqueue(job)).rejects.toThrow();
  await Promise.all([queue.init(), queue.init()]);
  await queue.init();
  expect(client.xgroup).toHaveBeenCalledTimes(1);
  expect(client.xgroup).toHaveBeenCalledWith(
    "CREATE",
    "durable_executions",
    "runner",
    "0-0",
    "MKSTREAM",
  );
  expect(await queue.enqueue(job)).toBe("11-0");
  await expect(queue.ack("11-0")).rejects.toThrow(/delivery handler/);
  await queue.dispose();
  expect(client.disconnect).toHaveBeenCalledTimes(1);
});

it("closes the connection on a failed server capability check and can retry", async () => {
  const { queue, client } = setup();
  client.xautoclaim.mockRejectedValueOnce(
    new Error("unknown command XAUTOCLAIM"),
  );
  await expect(queue.init()).rejects.toThrow("unknown command XAUTOCLAIM");
  expect(client.disconnect).toHaveBeenCalledTimes(1);
  client.xgroup.mockRejectedValueOnce(new Error("NOPERM"));
  await expect(queue.init()).rejects.toThrow("NOPERM");
  expect(client.disconnect).toHaveBeenCalledTimes(2);
  await queue.init();
  await queue.dispose();
  expect(client.disconnect).toHaveBeenCalledTimes(3);
});

it("disposes a connection opened during shutdown before enabling the queue", async () => {
  const { queue, client } = setup();
  const group = deferred<string>();
  client.xgroup.mockReturnValueOnce(group.promise);
  const opened = queue.init();
  const disposed = queue.dispose();
  group.resolve("OK");
  await Promise.all([opened, disposed]);
  expect(client.disconnect).toHaveBeenCalledTimes(1);
  await expect(queue.consume(jest.fn())).rejects.toThrow();
});

it("leaves an opening failure with the caller while shutdown completes", async () => {
  const { queue, client } = setup();
  const group = deferred<never>();
  client.xgroup.mockReturnValueOnce(group.promise);
  const opened = queue.init();
  const disposed = queue.dispose();
  group.reject(new Error("cannot open"));
  await expect(opened).rejects.toThrow("cannot open");
  await disposed;
  expect(client.disconnect).toHaveBeenCalledTimes(1);
});

it("stops a read that returns after cancellation without delivering the message", async () => {
  const { queue, reader } = setup();
  const pending = deferred<[string, StreamEntry[]]>();
  reader.xautoclaim.mockReturnValueOnce(pending.promise);
  await queue.init();
  const handler = jest.fn();
  await queue.consume(handler);
  await expect(queue.consume(handler)).rejects.toThrow(/active consumer/);
  await queue.cancelConsumer();
  pending.resolve(["0-0", []]);
  await sleep(0);
  expect(reader.xreadgroup).not.toHaveBeenCalled();
  await queue.dispose();
});

it("retries consumer cleanup during disposal if Redis was unavailable during cooldown", async () => {
  const { queue, client, logger } = setup();
  await queue.init();
  await queue.consume(jest.fn());
  client.eval.mockRejectedValueOnce(new Error("Redis unavailable"));
  await queue.cancelConsumer();
  expect(logger.error).toHaveBeenCalledWith(
    "Redis Streams consumer cleanup failed.",
    expect.any(Object),
  );
  await queue.dispose();
  expect(client.eval).toHaveBeenCalledTimes(2);
  expect(client.disconnect).toHaveBeenCalledTimes(1);
});

it("drops a delivery whose claim changes before it reaches the handler", async () => {
  const { queue, client, reader } = setup();
  const checked = deferred<number>();
  const checking = deferred<void>();
  client.eval.mockImplementationOnce(async () => {
    checking.resolve();
    return await checked.promise;
  });
  reader.xreadgroup.mockResolvedValueOnce([["stream", [entry]]]);
  await queue.init();
  const handler = jest.fn();
  await queue.consume(handler);
  await checking.promise;
  await queue.cancelConsumer();
  checked.resolve(1);
  await sleep(0);
  expect(handler).not.toHaveBeenCalled();
  await queue.dispose();
});

it("keeps settling possible after a transient acknowledgment failure", async () => {
  const { queue, client, reader } = setup();
  const settled = deferred<void>();
  reader.xreadgroup.mockResolvedValueOnce([["stream", [entry]]]);
  client.eval
    .mockResolvedValueOnce(1)
    .mockRejectedValueOnce(new Error("lost connection"));
  await queue.init();
  try {
    await queue.consume(async (message) => {
      await expect(queue.ack(message.id)).rejects.toThrow("lost connection");
      await queue.nack(message.id, false);
      await queue.ack(message.id);
      settled.resolve();
    });
    await settled.promise;
    expect(client.eval.mock.calls.map((call) => call[6])).toEqual([
      "attempts",
      "settle",
      "settle",
    ]);
  } finally {
    await queue.dispose();
  }
});

it("does not renew a delivery while a settlement is in flight", async () => {
  const { queue, client, reader } = setup();
  const settle = deferred<number>();
  const called = deferred<void>();
  const completed = deferred<void>();
  reader.xreadgroup.mockResolvedValueOnce([["stream", [entry]]]);
  client.eval.mockResolvedValueOnce(1).mockImplementationOnce(async () => {
    called.resolve();
    return await settle.promise;
  });
  await queue.init();
  try {
    await queue.consume(async (message) => {
      await queue.ack(message.id);
      completed.resolve();
    });
    await called.promise;
    await sleep(40);
    expect(client.eval.mock.calls.map((call) => call[6])).toEqual([
      "attempts",
      "settle",
    ]);
  } finally {
    settle.resolve(1);
    await completed.promise;
    await queue.dispose();
  }
});

it("logs a transient read error even when the logger rejects", async () => {
  const { queue, reader, logger } = setup();
  const reported = deferred<void>();
  reader.xautoclaim.mockRejectedValueOnce(new Error("lost connection"));
  logger.error.mockImplementationOnce(async () => {
    reported.resolve();
    throw new Error("logger failed");
  });
  await queue.init();
  await queue.consume(jest.fn());
  await reported.promise;
  expect(logger.error).toHaveBeenCalledWith(
    "Redis Streams delivery failed.",
    expect.any(Object),
  );
  await queue.dispose();
});

it("retries a transient heartbeat failure and stops renewing a lost claim", async () => {
  const { queue, client, reader, logger } = setup();
  const lost = deferred<void>();
  const release = deferred<void>();
  reader.xreadgroup.mockResolvedValueOnce([["stream", [entry]]]);
  client.eval
    .mockResolvedValueOnce(1)
    .mockRejectedValueOnce(new Error("heartbeat failed"))
    .mockImplementationOnce(async () => {
      lost.resolve();
      return 0;
    });
  await queue.init();
  try {
    await queue.consume(async () => {
      await release.promise;
    });
    // Unref'd heartbeats need the test process to stay alive during the active delivery.
    const deadline = sleep(1000).then(() => {
      throw new Error("heartbeat did not renew");
    });
    await Promise.race([lost.promise, deadline]);
    expect(logger.error).toHaveBeenCalledWith(
      "Redis Streams delivery heartbeat failed.",
      expect.any(Object),
    );
    await sleep(40);
    expect(client.eval.mock.calls.map((call) => call[6])).toEqual([
      "attempts",
      "heartbeat",
      "heartbeat",
    ]);
  } finally {
    release.resolve();
    await queue.dispose();
  }
});

it("requires a Redis URL when no preset URL is available", () => {
  const logger = new Logger({
    printThreshold: null,
    printStrategy: "pretty",
    bufferLogs: false,
  });
  expect(() =>
    createDurableQueue(
      { transport: "redis-streams" },
      deriveDurableIsolation({ namespace: "app" }),
      logger,
    ),
  ).toThrow(/require a Redis URL/);
});
