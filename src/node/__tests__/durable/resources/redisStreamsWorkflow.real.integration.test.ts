import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { r, RedisStore, resources, run, tags, waitUntil } from "../../../node";

const redisUrl =
  process.env.REAL_INFRASTRUCTURE_REDIS_URL ??
  process.env.DURABLE_TEST_REDIS_URL;
const postgresUrl =
  process.env.REAL_INFRASTRUCTURE_POSTGRES_URL ??
  process.env.DURABLE_TEST_POSTGRES_URL;

const describeWithRedis = redisUrl ? describe : describe.skip;
describeWithRedis(
  "durable: Redis Streams workflow presets (real integration)",
  () => {
    const cases = [
      [
        "hands off starts and timer resumptions with Redis",
        "redis",
        redisUrl,
        false,
      ],
      [
        "hands off starts and timer resumptions with Postgres",
        "postgres",
        redisUrl && postgresUrl,
        false,
      ],
      [
        "resumes a reclaimed job after the former worker's execution lease clears",
        "redis",
        redisUrl,
        true,
      ],
    ] as const;

    const availableCases = redisUrl ? cases.filter(([, , url]) => url) : cases;
    it.each(availableCases)(
      "%s",
      async (_description, backend, _available, reclaim) => {
        const namespace = `runner-stream-test-${randomUUID()}`;
        const stream = `${namespace}:dispatch`;
        const redis = new Redis(redisUrl!);
        const redisWorkflow = resources.redisWorkflow.fork("workflow");
        const postgresWorkflow = resources.postgresWorkflow.fork("workflow");
        const durable = backend === "redis" ? redisWorkflow : postgresWorkflow;
        const started = jest.fn();
        const task = r
          .task("example")
          .dependencies({ durable })
          .tags([tags.durableWorkflow.with({ key: "streams.example" })])
          .run(async (_input, { durable }) => {
            const context = durable.use();
            await context.step("started", async () => {
              started();
            });
            if (!reclaim) await context.sleep(30);
            return "completed";
          })
          .build();

        function app(consume: boolean) {
          const config = {
            namespace,
            timers: { enabled: consume && !reclaim, pollIntervalMs: 10 },
            garbageCollection: { enabled: false },
          };
          const queue = {
            transport: "redis-streams",
            name: stream,
            consume,
            visibilityTimeoutMs: reclaim ? 100 : undefined,
          } as const;
          const registration =
            backend === "redis"
              ? redisWorkflow.with({
                  ...config,
                  redis: { url: redisUrl! },
                  queue,
                })
              : postgresWorkflow.with({
                  ...config,
                  postgres: { connectionString: postgresUrl! },
                  queue: { ...queue, url: redisUrl! },
                });
          return r
            .resource("redis-streams-app")
            .register([resources.durable, registration, task])
            .build();
        }

        try {
          const producer = await run(app(false));
          const formerWorkerStore = reclaim
            ? new RedisStore({
                redis: redisUrl!,
                prefix: `durable:${namespace}:`,
              })
            : undefined;
          try {
            const api = producer.getResourceValue(durable);
            const id = await api.start(task, undefined);
            expect(started).not.toHaveBeenCalled();
            expect(await redis.xlen(stream)).toBe(1);
            const lockResource = `execution:${id}`;
            const oldLease = await formerWorkerStore?.acquireLock(
              lockResource,
              8_000,
            );
            if (formerWorkerStore) {
              expect(oldLease).toEqual(expect.any(String));
              await redis.xreadgroup(
                "GROUP",
                "runner",
                "former-worker",
                "COUNT",
                1,
                "STREAMS",
                stream,
                ">",
              );
            }

            const worker = await run(app(true));
            try {
              if (formerWorkerStore) {
                await waitUntil(
                  async () => {
                    const pending = await redis.xpending(
                      stream,
                      "runner",
                      "-",
                      "+",
                      1,
                    );
                    return Array.isArray(pending[0]) && pending[0][3] === 2;
                  },
                  { timeoutMs: 4_000, intervalMs: 10 },
                );
                expect(started).not.toHaveBeenCalled();
                await formerWorkerStore.releaseLock(lockResource, oldLease!);
              }
              await expect(api.wait(id, { timeout: 7_000 })).resolves.toBe(
                "completed",
              );
              expect(started).toHaveBeenCalledTimes(1);
            } finally {
              await worker.dispose();
            }
            expect(await redis.xlen(stream)).toBe(0);
          } finally {
            try {
              await producer.dispose();
            } finally {
              await formerWorkerStore?.dispose();
            }
          }
        } finally {
          try {
            await redis.del(stream);
          } finally {
            redis.disconnect();
          }
        }
      },
    );
  },
);
