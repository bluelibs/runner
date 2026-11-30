import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { r, run } from "../../../../public";
import { resources, tags } from "../../../node";
import { PostgresStore } from "../../../durable/store/PostgresStore";
import { PostgresEventBus } from "../../../durable/bus/PostgresEventBus";
import { registerSqlExecContractTests } from "./sqlStoreContract.exec.helpers";
import { registerSqlViewsContractTests } from "./sqlStoreContract.viewsRetention.helpers";
import { registerSqlRetentionContractTests } from "./sqlStoreContract.retention.helpers";
import { registerSqlSignalContractTests } from "./sqlStoreContract.signals.helpers";
import { registerSqlTimersAndCommandsContractTests } from "./sqlStoreContract.timersCommands.helpers";
import { registerPostgresConcurrencyTests } from "./postgresConcurrency.helpers";

const postgresUrl =
  process.env.REAL_INFRASTRUCTURE_POSTGRES_URL ??
  process.env.DURABLE_TEST_POSTGRES_URL;
const describeIfPostgres = postgresUrl ? describe : describe.skip;

describeIfPostgres("durable: PostgresStore (real integration)", () => {
  const runNamespacePrefix = `runner-real-${randomUUID()}`;
  const factory = {
    createStore: async (config?: {
      namespace?: string;
      autoCreateTables?: boolean;
    }) =>
      new PostgresStore({
        connectionString: postgresUrl!,
        namespace: `${runNamespacePrefix}:${config?.namespace ?? "default"}`,
        autoCreateTables: config?.autoCreateTables,
      }),
  };

  registerSqlExecContractTests("PostgresStore(real)", factory);
  registerSqlViewsContractTests("PostgresStore(real)", factory);
  registerSqlRetentionContractTests("PostgresStore(real)", factory);
  registerSqlSignalContractTests("PostgresStore(real)", factory);
  registerSqlTimersAndCommandsContractTests("PostgresStore(real)", factory);
  registerPostgresConcurrencyTests(postgresUrl!);

  it("wakes a result waiter on another runtime before the first fallback poll", async () => {
    const namespace = `${runNamespacePrefix}:wait`;
    const approve = r.event<number>("approve").build();
    const durable = resources.postgresWorkflow.fork("pg-wait");
    const registration = durable.with({
      namespace,
      // The listener must leave capacity for normal queries and transactions.
      postgres: { connectionString: postgresUrl!, poolConfig: { max: 1 } },
      wait: { defaultPollIntervalMs: 15_000 },
      timers: { enabled: false },
      garbageCollection: { enabled: false },
    });
    const task = r
      .task("pg-wait-task")
      .dependencies({ durable })
      .tags([tags.durableWorkflow.with({ signals: [approve] })])
      .run(async (_input: undefined, { durable }) =>
        durable.use().waitForSignal(approve),
      )
      .build();
    const app = r
      .resource("app-pg-wait")
      .register([resources.durable, registration, task])
      .build();

    const workerRuntime = await run(app);
    try {
      const waitingRuntime = await run(app);
      try {
        const worker = workerRuntime.getResourceValue(durable);
        const waiting = waitingRuntime.getResourceValue(durable);
        const id = await worker.start(task);
        const subscribe = PostgresEventBus.prototype.subscribe;
        let markSubscribed!: () => void;
        const subscribed = new Promise<void>((resolve) => {
          markSubscribed = resolve;
        });
        const subscription = jest
          .spyOn(PostgresEventBus.prototype, "subscribe")
          .mockImplementation(async function (
            this: PostgresEventBus,
            channel,
            handler,
          ) {
            await subscribe.call(this, channel, handler);
            if (channel === `execution:${id}`) markSubscribed();
          });

        try {
          const result = waiting.wait(id, { timeout: 3_000 });
          // The deadline rechecks the store itself. Race an earlier, independent timer.
          const observed = Promise.race([
            result,
            setTimeout(2_000, "missed notification", { ref: false }),
          ]);
          await Promise.race([subscribed, observed]);
          await worker.signal(id, approve, 42);
          await expect(observed).resolves.toEqual({
            kind: "signal",
            payload: 42,
          });
          await result;
        } finally {
          subscription.mockRestore();
        }
      } finally {
        await waitingRuntime.dispose();
      }
    } finally {
      await workerRuntime.dispose();
    }
  });

  it("executes a real Postgres workflow via postgresWorkflow with two-stage receipt retention", async () => {
    const namespace = `${runNamespacePrefix}:e2e`;
    const approve = r.event<{ ok: boolean }>("approve").build();
    const durableRes = resources.postgresWorkflow.fork("pg-real-e2e-durable");
    const durableRegistration = durableRes.with({
      namespace,
      postgres: { connectionString: postgresUrl! },
      timers: { enabled: true, pollIntervalMs: 10 },
      garbageCollection: { enabled: false },
    });

    const task = r
      .task("pg-real-e2e")
      .dependencies({ durable: durableRes })
      .tags([
        tags.durableWorkflow.with({
          signals: [approve],
          retention: {
            onComplete: { afterMs: 50 },
            receipts: { afterMs: 250 },
          },
        }),
      ])
      .run(async (input: number, { durable }) => {
        const d = durable.use();
        const doubled = await d.step("double", async () => input * 2);
        await d.replaceState({ doubled });
        const sig = await d.waitForSignal(approve);
        return { doubled, sig };
      })
      .build();

    const app = r
      .resource("app-pg-real-e2e")
      .register([resources.durable, durableRegistration, task])
      .build();

    const runtime = await run(app);
    const store = new PostgresStore({
      connectionString: postgresUrl!,
      namespace,
    });
    try {
      const durable = runtime.getResourceValue(durableRes);
      const id = await durable.start(task, 21, { idempotencyKey: "real-k" });
      await durable.signal(id, approve, { ok: true });
      await expect(durable.wait(id)).resolves.toEqual({
        doubled: 42,
        sig: { kind: "signal", payload: { ok: true } },
      });
      const exec = (await store.getExecution(id))!;
      const at = exec.completedAt!.getTime();
      expect(await store.collectCompletedHistory(new Date(at + 60), 10)).toBe(
        1,
      );
      expect(await store.collectExpiredReceipts(new Date(at + 300), 10)).toBe(
        1,
      );
      expect(await store.getExecution(id)).toBeNull();
    } finally {
      await store.dispose();
      await runtime.dispose();
    }
  });
});
