import {
  desired,
  manifest,
  setup,
  workflow,
} from "./reconcileSchedules.helpers";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("deployment schedule reconciliation", () => {
  it("ignores a retired managed timer if a manual schedule reuses its id and deadline", async () => {
    const { store, service, durable } = setup();
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
    const cron = { id: "daily", cron: "0 9 * * *", timezone: "UTC" };
    try {
      await durable.reconcileSchedules(
        manifest({
          schedules: [{ ...cron, task: workflow, input: "managed" }],
          mode: "apply",
        }),
      );
      const managed = (await durable.getSchedule(cron.id))!;
      const [oldTimer] = await store.getReadyTimers(managed.nextRun!);
      await durable.reconcileSchedules(
        manifest({ schedules: [], mode: "apply" }),
      );
      await durable.ensureSchedule(workflow, "manual", cron);
      expect((await durable.getSchedule(cron.id))!.nextRun).toEqual(
        managed.nextRun,
      );

      await service.handleTimer(oldTimer!);
      expect(await store.listExecutions({ workflowKey: "reports" })).toEqual(
        [],
      );
      expect(
        (await store.getReadyTimers(managed.nextRun!)).map(({ id }) => id),
      ).toEqual(["sched:daily"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("preserves next run on a retry and fences old timers after a cadence change or resume", async () => {
    const { store, service, durable } = setup();
    const apply = (overrides = {}) =>
      durable.reconcileSchedules(
        manifest({ schedules: [{ ...desired, ...overrides }], mode: "apply" }),
      );
    await apply();
    const initial = (await durable.getSchedule("daily"))!;
    await apply({ input: "updated" });
    expect(await durable.getSchedule("daily")).toMatchObject({
      nextRun: initial.nextRun,
      timerId: initial.timerId,
      input: "updated",
    });
    const [oldTimer] = await store.getReadyTimers(initial.nextRun!);
    await apply({ interval: 120_000 });
    const updated = (await durable.getSchedule("daily"))!;
    expect(updated.timerId).not.toBe(initial.timerId);
    await service.handleTimer(oldTimer!);
    expect(await store.listExecutions({ workflowKey: "reports" })).toEqual([]);
    await durable.updateSchedule("daily", { interval: 180_000 });
    const edited = (await durable.getSchedule("daily"))!;
    expect(edited.timerId).not.toBe(updated.timerId);
    await durable.pauseSchedule("daily");
    await durable.resumeSchedule("daily");
    expect((await durable.getSchedule("daily"))!.timerId).not.toBe(
      edited.timerId,
    );
  });

  it("moves future occurrences to a declared replacement workflow", async () => {
    const { store, service, durable } = setup();
    await durable.reconcileSchedules(manifest({ mode: "apply" }));
    const original = (await durable.getSchedule("daily"))!;
    const [oldTimer] = await store.getReadyTimers(original.nextRun!);

    await durable.reconcileSchedules(
      manifest({
        schedules: [{ ...desired, task: "legacy", input: undefined }],
        availableWorkflows: [{ workflowKey: "legacy" }],
        mode: "apply",
      }),
    );
    const updated = (await durable.getSchedule("daily"))!;
    expect(updated).toMatchObject({
      workflowKey: "legacy",
      owner: "reporting",
    });
    expect(updated.workflowVersion).toBeUndefined();
    expect(updated.timerId).not.toBe(original.timerId);

    await service.handleTimer(oldTimer!);
    const [newTimer] = await store.getReadyTimers(updated.nextRun!);
    await service.handleTimer(newTimer!);
    expect(await store.listExecutions({ workflowKey: "legacy" })).toHaveLength(
      1,
    );
    expect(await store.listExecutions({ workflowKey: "reports" })).toHaveLength(
      0,
    );
    expect(
      (await durable.getSchedule("daily"))!.nextRun!.getTime(),
    ).toBeGreaterThan(updated.nextRun!.getTime());
  });

  it("does not rearm a retired occurrence or delete a replacement timer while an old run is starting", async () => {
    const { store, service, durable } = setup();
    await durable.reconcileSchedules(manifest({ mode: "apply" }));
    const old = (await durable.getSchedule("daily"))!;
    const [timer] = await store.getReadyTimers(old.nextRun!);
    const entered = deferred();
    const proceed = deferred();
    const dispatch = service._executionManager.recoverExecution.bind(
      service._executionManager,
    );
    jest
      .spyOn(service._executionManager, "recoverExecution")
      .mockImplementationOnce(async (id) => {
        entered.resolve();
        await proceed.promise;
        return dispatch(id);
      });

    const firing = service.handleTimer(timer!);
    try {
      await entered.promise;
      await durable.reconcileSchedules(
        manifest({ schedules: [], mode: "apply" }),
      );
      await durable.reconcileSchedules(manifest({ mode: "apply" }));
    } finally {
      proceed.resolve();
      await firing;
    }
    const replacement = (await durable.getSchedule("daily"))!;
    expect(replacement.timerId).not.toBe(old.timerId);
    expect(
      (await store.getReadyTimers(replacement.nextRun!)).map(({ id }) => id),
    ).toEqual([replacement.timerId]);
    expect(await store.listExecutions({ workflowKey: "reports" })).toHaveLength(
      1,
    );
  });
});
