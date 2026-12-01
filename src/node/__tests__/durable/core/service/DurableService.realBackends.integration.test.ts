import { randomBytes } from "node:crypto";
import { r, resources, run } from "../../../../node";

const redisUrl = process.env.DURABLE_TEST_REDIS_URL ?? "redis://localhost:6379";
const rabbitUrl = process.env.DURABLE_TEST_RABBIT_URL ?? "amqp://localhost";

const shouldRun = process.env.DURABLE_INTEGRATION === "1";
const namespace =
  process.env.DURABLE_TEST_NAMESPACE ?? "durable-integration-durable";

(shouldRun ? describe : describe.skip)("durable: real backends", () => {
  it.each(["unsigned", "signed"])(
    "executes with Redis + %s RabbitMQ dispatch",
    async (mode) => {
      const durable = resources.redisWorkflow.fork(
        "durable-integration-durable",
      );
      const durableRegistration = durable.with({
        namespace: `${namespace}-${mode}`,
        redis: { url: redisUrl },
        queue: {
          url: rabbitUrl,
          consume: true,
          quorum: true,
          ...(mode === "signed"
            ? { deliverySigningKey: randomBytes(32).toString("hex") }
            : {}),
        },
      });

      let ran = 0;
      const task = r
        .task("durable-integration-task")
        .dependencies({ durable })
        .run(async (_input: { v: number }, { durable }) => {
          const ctx = durable.use();
          return await ctx.step("once", async () => {
            ran += 1;
            return { ok: true, ran };
          });
        })
        .build();

      const app = r
        .resource("app")
        .register([resources.durable, durableRegistration, task])
        .build();

      const runtime = await run(app, { logs: { printThreshold: null } });
      const service = runtime.getResourceValue(durable);

      try {
        const result = await service.startAndWait(task, { v: 1 });
        expect(result.data.ok).toBe(true);
        expect(result.data.ran).toBe(1);
        expect(result.durable.executionId).toEqual(expect.any(String));
      } finally {
        await runtime.dispose();
      }
    },
    30_000,
  );
});
