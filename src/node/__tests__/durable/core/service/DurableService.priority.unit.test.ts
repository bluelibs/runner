import { r } from "../../../../..";
import { DurableService } from "../../../../durable/core/DurableService";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import { createTaskExecutor } from "../../helpers/DurableService.unit.helpers";

function priorityTask(id: string) {
  return r
    .task(id)
    .run(async () => "ok")
    .build();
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
});
