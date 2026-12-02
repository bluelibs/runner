import { DurableService } from "../../../../durable/core/DurableService";
import type { ReconcileSchedulesOptions } from "../../../../durable/core/interfaces/service";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import {
  desired,
  legacy,
  manifest,
  setup,
  workflow,
} from "./reconcileSchedules.helpers";

describe("deployment schedule reconciliation", () => {
  it("previews and retires only the owner's omitted schedules across deployments", async () => {
    const { store, durable } = setup();
    await durable.schedule(legacy, undefined, {
      id: "dashboard",
      interval: 250,
    });
    await durable.schedule(legacy, undefined, { id: "once", delay: 500 });
    await durable.reconcileSchedules(manifest({ mode: "apply" }));
    await durable.reconcileSchedules(
      manifest({
        owner: "another-app",
        schedules: [
          {
            id: "other",
            task: legacy,
            input: undefined,
            cron: "0 9 * * *",
            timezone: "UTC",
          },
        ],
        mode: "apply",
      }),
    );

    const restored = new MemoryStore();
    restored.restoreSnapshot(store.exportSnapshot());
    const newDeploy = setup(restored).durable;
    const options = manifest({
      schedules: [],
      availableWorkflows: [{ workflowKey: "legacy" }],
    });
    expect(
      await newDeploy.reconcileSchedules({ ...options, mode: "preview" }),
    ).toEqual({
      upsertScheduleIds: [],
      removeScheduleIds: ["daily"],
      missingWorkflows: [],
    });
    expect(await newDeploy.getSchedule("daily")).toMatchObject({
      owner: "reporting",
    });
    await newDeploy.reconcileSchedules(options);
    expect(await newDeploy.getSchedule("daily")).toBeNull();
    expect(
      (await newDeploy.listSchedules()).map(({ id }) => id).sort(),
    ).toEqual(["dashboard", "other"]);
    expect(
      (await restored.getReadyTimers(new Date(Date.now() + 1000))).some(
        ({ id }) => id === "once:once",
      ),
    ).toBe(true);
    expect(
      (await newDeploy.reconcileSchedules({ ...options, mode: "apply" }))
        .removeScheduleIds,
    ).toEqual([]);
  });

  it("uses exact fleet versions and blocks all writes while a surviving schedule is missing one", async () => {
    const { service, durable } = setup();
    await durable.reconcileSchedules(manifest({ mode: "apply" }));
    await durable.schedule(workflow, "external", {
      id: "external",
      interval: 750,
    });
    await durable.schedule(legacy, undefined, { id: "paused", interval: 100 });
    await durable.pauseSchedule("paused");

    const options = manifest({
      schedules: [
        { ...desired, id: "replacement", task: legacy, input: undefined },
      ],
      availableWorkflows: [
        { workflowKey: "reports", workflowVersion: 2 },
        { workflowKey: "legacy" },
      ],
    });
    expect(
      (await durable.reconcileSchedules({ ...options, mode: "preview" }))
        .missingWorkflows,
    ).toEqual([
      { scheduleId: "external", workflowKey: "reports", workflowVersion: 1 },
    ]);
    await expect(durable.reconcileSchedules(options)).rejects.toThrow(
      /external.*reports.*version 1/,
    );
    expect(await durable.getSchedule("daily")).not.toBeNull();
    expect(await durable.getSchedule("replacement")).toBeNull();

    await service.pauseSchedule("external");
    await service.resumeSchedule("paused");
    const withoutLegacy = { ...options, availableWorkflows: [] };
    expect(
      (await durable.reconcileSchedules({ ...withoutLegacy, mode: "preview" }))
        .missingWorkflows,
    ).toEqual([
      { scheduleId: "paused", workflowKey: "legacy" },
      { scheduleId: "replacement", workflowKey: "legacy" },
    ]);
    await expect(
      durable.reconcileSchedules({ ...withoutLegacy, mode: "apply" }),
    ).rejects.toThrow(/paused.*legacy.*unversioned/);
    await durable.reconcileSchedules({ ...options, mode: "apply" });
    expect(await durable.getSchedule("daily")).toBeNull();
    expect(await durable.getSchedule("replacement")).toMatchObject({
      workflowKey: "legacy",
    });
  });

  it("accepts a pinned schedule whose implementation is only available on a different worker", async () => {
    const { store, durable } = setup();
    await durable.reconcileSchedules(manifest({ mode: "apply" }));
    const checkFleet = new DurableService({ store, tasks: [legacy] });
    await expect(
      checkFleet.reconcileSchedules(
        manifest({ owner: "another-app", schedules: [], mode: "apply" }),
      ),
    ).resolves.toMatchObject({ missingWorkflows: [] });
  });

  it("prevalidates duplicates, cadence, and conflicts with existing schedules", async () => {
    const { service, durable } = setup();
    const apply = (schedules: ReconcileSchedulesOptions["schedules"]) =>
      durable.reconcileSchedules(manifest({ schedules, mode: "apply" }));
    await expect(apply([desired, desired])).rejects.toThrow(/more than once/);
    await expect(
      apply([desired, { ...desired, id: "invalid", interval: 0 }]),
    ).rejects.toThrow(/invalid interval/);
    expect(await durable.listSchedules()).toEqual([]);

    await durable.ensureSchedule(workflow, "manual", {
      id: desired.id,
      interval: 500,
    });
    await expect(apply([desired])).rejects.toThrow(/manual management/);
    await service.removeSchedule(desired.id);
    await apply([desired]);
    await expect(
      durable.reconcileSchedules(manifest({ owner: "another-owner" })),
    ).rejects.toThrow(/owner 'reporting'/);
    await expect(
      durable.ensureSchedule(workflow, "manual", {
        id: desired.id,
        interval: 500,
      }),
    ).rejects.toThrow(/owner 'reporting'/);
    await expect(
      durable.schedule(workflow, "manual", { id: desired.id, interval: 500 }),
    ).rejects.toThrow(/owner 'reporting'/);
  });

  it("supports read-only preview on legacy stores without locking and reports unsupported adapters", async () => {
    const { store, service, durable } = setup();
    Object.defineProperty(store, "acquireLock", { value: undefined });
    await expect(
      durable.reconcileSchedules(manifest({ mode: "preview" })),
    ).resolves.toMatchObject({ upsertScheduleIds: ["daily"] });
    await expect(
      durable.reconcileSchedules(manifest({ mode: "apply" })),
    ).rejects.toThrow(/requires.*locking/);
    Object.defineProperty(service, "reconcileSchedules", { value: undefined });
    await expect(durable.reconcileSchedules(manifest())).rejects.toThrow(
      /does not support/,
    );
  });

  it("can retry a partially applied manifest without shifting the new timer", async () => {
    const { store, durable } = setup();
    await durable.reconcileSchedules(manifest({ mode: "apply" }));
    const options = manifest({
      schedules: [{ ...desired, id: "weekly" }],
      mode: "apply",
    });
    jest
      .spyOn(store, "deleteSchedule")
      .mockRejectedValueOnce(new Error("store unavailable"));
    await expect(durable.reconcileSchedules(options)).rejects.toThrow(
      "store unavailable",
    );
    const firstWrite = (await durable.getSchedule("weekly"))!;
    await durable.reconcileSchedules(options);
    expect(await durable.getSchedule("daily")).toBeNull();
    expect(await durable.getSchedule("weekly")).toMatchObject({
      nextRun: firstWrite.nextRun,
      timerId: firstWrite.timerId,
    });
  });
});
