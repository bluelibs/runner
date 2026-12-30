import { r, resources, run } from "../../../..";
import { initDurableService } from "../../../../durable/core/DurableService";
import type { DurableServiceConfig } from "../../../../durable/core/interfaces/service";
import { ExecutionStatus } from "../../../../durable/core/types";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import { createTaskExecutor } from "../../helpers/DurableService.unit.helpers";
import { desired, workflow } from "./reconcileSchedules.helpers";

const timers = { enabled: false };

function boot(
  store: MemoryStore,
  config: Omit<DurableServiceConfig, "store"> = {},
) {
  return initDurableService({
    store,
    timers,
    retention: { onComplete: "retain" },
    taskExecutor: createTaskExecutor({ [workflow.id]: async (name) => name }),
    ...config,
  });
}

describe("startup schedule reconciliation", () => {
  it("reconciles schedules on the built-in workflow resource", async () => {
    const durable = resources.memoryWorkflow.fork("workflow");
    const app = r
      .resource("schedule-app")
      .register([
        resources.durable,
        durable.with({ schedules: [desired], timers }),
        workflow,
      ])
      .build();
    const runtime = await run(app);
    try {
      expect(
        await runtime.getResourceValue(durable).getSchedule(desired.id),
      ).toMatchObject({
        owner: "default",
        workflowKey: "reports",
        workflowVersion: 1,
        status: "active",
      });
    } finally {
      await runtime.dispose();
    }
  });

  it("retires an omitted schedule before timers run and preserves its completed execution", async () => {
    const store = new MemoryStore();
    const before = await boot(store, { schedules: [desired] });
    try {
      const schedule = (await before.getSchedule(desired.id))!;
      const [due] = await store.getReadyTimers(schedule.nextRun!);
      await before.handleTimer(due!);
    } finally {
      await before.stop();
    }

    const [completed] = await store.listExecutions({ workflowKey: "reports" });
    expect(completed).toMatchObject({
      status: ExecutionStatus.Completed,
      result: "daily",
    });
    const after = await boot(store, { schedules: [] });
    try {
      expect(await after.getSchedule(desired.id)).toBeNull();
      for (const obsolete of await store.getReadyTimers(
        new Date(Date.now() + 180_000),
      )) {
        await after.handleTimer(obsolete);
      }
      expect(await store.listExecutions({ workflowKey: "reports" })).toEqual([
        completed,
      ]);
    } finally {
      await after.stop();
    }
  });

  it("keeps omitted schedules when pruning is disabled or this worker has no list", async () => {
    const store = new MemoryStore();
    const owner = "reports";
    const previous = await boot(store, {
      schedules: [desired],
      scheduleReconciliation: { owner },
    });
    await previous.stop();

    const worker = await boot(store);
    try {
      expect(await worker.getSchedule(desired.id)).toMatchObject({ owner });
    } finally {
      await worker.stop();
    }

    const current = await boot(store, {
      schedules: [{ ...desired, id: "weekly" }],
      scheduleReconciliation: { owner, prune: false },
    });
    try {
      expect(
        (await current.listSchedules()).map(({ id }) => id).sort(),
      ).toEqual(["daily", "weekly"]);
    } finally {
      await current.stop();
    }
  });

  it("fails startup before writing when the supplied fleet lacks a surviving workflow", async () => {
    const store = new MemoryStore();
    await expect(
      boot(store, {
        schedules: [desired],
        scheduleReconciliation: { availableWorkflows: [] },
      }),
    ).rejects.toThrow(/daily.*reports.*version 1/);
    expect(await store.listSchedules()).toEqual([]);
  });
});
