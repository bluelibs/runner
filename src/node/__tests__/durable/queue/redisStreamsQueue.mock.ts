import { RedisStreamsQueue } from "../../../durable/queue/RedisStreamsQueue";
import type { StreamEntry } from "../../../durable/queue/redisStreamsProtocol";
import { createIORedisClient } from "../../../durable/optionalDeps/ioredis";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export const entry: StreamEntry = [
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

export function setup() {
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
    xgroup: jest.fn(async (): Promise<unknown> => "OK"),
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
