import { r } from "../../../../..";
import { DurableService } from "../../../../durable/core/DurableService";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import { durableWorkflowTag } from "../../../../durable/tags/durableWorkflow.tag";
import { createTaskExecutor } from "../../helpers/DurableService.unit.helpers";

function priorityTask(id: string, descriptorPriority?: number) {
  const definition =
    descriptorPriority === undefined
      ? r.task(id)
      : r
          .task(id)
          .tags([durableWorkflowTag.with({ priority: descriptorPriority })]);
  return definition.run(async () => "ok").build();
}

describe("durable: execution priority", () => {
  it("persists safe integer priorities and treats omission as the default", async () => {
    const store = new MemoryStore();
    const task = priorityTask("priority-persist");
    const service = new DurableService({
      store,
      tasks: [task],
      taskExecutor: createTaskExecutor({ [task.id]: async () => "ok" }),
    });

    try {
      const high = await service.start(task, undefined, { priority: 7 });
      const low = await service.start(task, undefined, { priority: -3 });
      const normal = await service.start(task);

      expect((await store.getExecution(high))?.priority).toBe(7);
      expect((await store.getExecution(low))?.priority).toBe(-3);
      expect((await store.getExecution(normal))?.priority).toBeUndefined();
    } finally {
      await service.stop();
    }
  });

  it("rejects non-integer, non-number, and unsafe priorities before persistence", async () => {
    const store = new MemoryStore();
    const task = priorityTask("priority-invalid");
    const service = new DurableService({
      store,
      tasks: [task],
      taskExecutor: createTaskExecutor({ [task.id]: async () => "ok" }),
    });
    const invalid = [
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "3",
    ];

    try {
      for (const priority of invalid) {
        await expect(
          service.start(task, undefined, {
            priority: priority as number,
          }),
        ).rejects.toThrow(/priority/i);
      }
      expect(() => durableWorkflowTag.with({ priority: 1.5 })).toThrow();
      expect(await store.listExecutions()).toEqual([]);
    } finally {
      await service.stop();
    }
  });

  it("propagates schedule priority to its timers and executions", async () => {
    const store = new MemoryStore();
    const task = priorityTask("priority-scheduled");
    const service = new DurableService({
      store,
      tasks: [task],
      taskExecutor: createTaskExecutor({ [task.id]: async () => "ok" }),
    });

    try {
      await service.schedule(task, undefined, {
        at: new Date(0),
        priority: -5,
      });
      const [timer] = await store.getReadyTimers();
      expect(timer.priority).toBe(-5);

      await service.handleTimer(timer);
      const executions = await store.listExecutions();
      expect(executions).toHaveLength(1);
      expect(executions[0].priority).toBe(-5);
    } finally {
      await service.stop();
    }
  });

  it("validates and persists schedule priority updates", async () => {
    const store = new MemoryStore();
    const task = priorityTask("priority-schedule-update");
    const service = new DurableService({
      store,
      tasks: [task],
      taskExecutor: createTaskExecutor({ [task.id]: async () => "ok" }),
    });

    try {
      await service.ensureSchedule(task, undefined, {
        id: "priority-schedule",
        interval: 60_000,
        priority: 2,
      });
      expect((await store.getSchedule("priority-schedule"))?.priority).toBe(2);

      await service.updateSchedule("priority-schedule", { priority: -4 });
      expect((await store.getSchedule("priority-schedule"))?.priority).toBe(-4);
      const timers = await store.getReadyTimers(new Date(Date.now() + 120_000));
      expect(
        timers.find((timer) => timer.scheduleId === "priority-schedule")
          ?.priority,
      ).toBe(-4);

      await service.updateSchedule("priority-schedule", {
        priority: undefined,
      });
      expect((await store.getSchedule("priority-schedule"))?.priority).toBe(0);

      await expect(
        service.updateSchedule("priority-schedule", {
          priority: 1.5,
        }),
      ).rejects.toThrow(/priority/i);
      expect((await store.getSchedule("priority-schedule"))?.priority).toBe(0);
    } finally {
      await service.stop();
    }
  });

  it("uses the workflow descriptor priority as a default for starts and schedules", async () => {
    const store = new MemoryStore();
    const task = priorityTask("priority-descriptor", 12);
    const service = new DurableService({
      store,
      tasks: [task],
      taskExecutor: createTaskExecutor({ [task.id]: async () => "ok" }),
    });

    try {
      const inherited = await service.start(task);
      const overridden = await service.start(task, undefined, { priority: -2 });
      expect((await store.getExecution(inherited))?.priority).toBe(12);
      expect((await store.getExecution(overridden))?.priority).toBe(-2);

      const scheduleId = await service.ensureSchedule(task, undefined, {
        id: "descriptor-priority-schedule",
        interval: 60_000,
      });
      expect((await store.getSchedule(scheduleId))?.priority).toBe(12);
      const explicitSchedule = await service.ensureSchedule(task, undefined, {
        id: "explicit-priority-schedule",
        interval: 60_000,
        priority: -7,
      });
      expect((await store.getSchedule(explicitSchedule))?.priority).toBe(-7);

      const timers = await store.getReadyTimers(new Date(Date.now() + 120_000));
      expect(
        timers.find((timer) => timer.scheduleId === scheduleId)?.priority,
      ).toBe(12);
      expect(
        timers.find((timer) => timer.scheduleId === explicitSchedule)?.priority,
      ).toBe(-7);

      await service.schedule(task, undefined, {
        id: "descriptor-once",
        at: new Date(0),
      });
      const onceTimer = (await store.getReadyTimers()).find(
        (timer) => timer.id === "once:descriptor-once",
      );
      expect(onceTimer?.priority).toBe(12);
    } finally {
      await service.stop();
    }
  });

  it("carries execution priority through restart", async () => {
    const store = new MemoryStore();
    const task = priorityTask("priority-restart");
    const service = new DurableService({
      store,
      tasks: [task],
      taskExecutor: createTaskExecutor({ [task.id]: async () => "ok" }),
    });

    try {
      const executionId = await service.start(task, undefined, { priority: 6 });
      await service.wait(executionId, {
        timeout: 1_000,
        waitPollIntervalMs: 5,
      });
      const restartedId = await service.restartExecution(executionId);
      expect((await store.getExecution(restartedId))?.priority).toBe(6);
    } finally {
      await service.stop();
    }
  });
});
