import { Logger } from "../../../../models/Logger";
import { RedisStreamsQueue } from "../../../durable/queue/RedisStreamsQueue";
import { createDurableQueue } from "../../../durable/resources/createDurableQueue";
import { deriveDurableIsolation } from "../../../durable/resources/isolation";
import { deferred, entry, setup } from "./redisStreamsQueue.mock";

jest.mock("../../../durable/optionalDeps/ioredis");

beforeEach(() => jest.clearAllMocks());

it("recreates a missing group and requeues a reclaimed delivery with the preset defaults", async () => {
  const { reader, client } = setup();
  const logger = new Logger({
    printThreshold: null,
    printStrategy: "pretty",
    bufferLogs: false,
  });
  const queue = createDurableQueue(
    { transport: "redis-streams" },
    deriveDurableIsolation({ namespace: "app" }),
    logger,
    "redis://localhost",
  );
  if (!(queue instanceof RedisStreamsQueue)) {
    throw new Error("Expected the preset to create a Redis Streams queue.");
  }
  const requeued = deferred<void>();
  const stream = "durable_executions:app";
  reader.xautoclaim
    .mockRejectedValueOnce(new Error("NOGROUP was removed"))
    .mockResolvedValueOnce(["0-0", [entry]]);
  client.eval.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
  await queue.init();
  try {
    await queue.consume(async (message) => {
      expect(message).toMatchObject({
        id: entry[0],
        attempts: 2,
        reclaimed: true,
      });
      await queue.nack(message.id);
      requeued.resolve();
    });
    await requeued.promise;
    expect(reader.xgroup).toHaveBeenCalledWith(
      "CREATE",
      stream,
      "runner",
      "0-0",
      "MKSTREAM",
    );
    expect(client.eval.mock.calls[1]).toEqual([
      expect.any(String),
      1,
      stream,
      "runner",
      entry[0],
      expect.any(String),
      "retry",
      30_000,
    ]);
  } finally {
    await queue.dispose();
  }
});

it("logs only the entry ID when discarding a malformed message", async () => {
  const { queue, reader, client, logger } = setup();
  const discarded = deferred<void>();
  reader.xreadgroup
    .mockResolvedValueOnce([["stream", [["10-0", ["unexpected", "private"]]]]])
    .mockResolvedValueOnce([["stream", [["10-1", ["message", "private"]]]]]);
  logger.error.mockImplementation(async () => {
    if (logger.error.mock.calls.length === 2) discarded.resolve();
  });
  const handler = jest.fn();
  await queue.init();
  try {
    await queue.consume(handler);
    await discarded.promise;
    expect(handler).not.toHaveBeenCalled();
    expect(logger.error.mock.calls).toEqual(
      ["10-0", "10-1"].map((messageId) => [
        "Discarded invalid Redis Streams workflow message.",
        { data: { messageId } },
      ]),
    );
    expect(client.eval.mock.calls.map((call) => call[6])).toEqual([
      "attempts",
      "settle",
      "attempts",
      "settle",
    ]);
  } finally {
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
