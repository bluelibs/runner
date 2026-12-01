import { AsyncLocalStorage } from "node:async_hooks";
import { r } from "../../../../..";
import { DurableService } from "../../../../durable/core/DurableService";
import { DurableOperator } from "../../../../durable/core/DurableOperator";
import type { IDurableContext } from "../../../../durable/core/interfaces/context";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import {
  createTaskExecutor,
  SpyQueue,
} from "../../helpers/DurableService.unit.helpers";

function rejectingTask(id: string) {
  return r
    .task(id)
    .inputSchema<{ orderId: string }>({
      parse: () => {
        throw new Error("orderId is required");
      },
    })
    .run(async () => "ok")
    .build();
}

function normalizingTask(id: string) {
  return r
    .task(id)
    .inputSchema<{ orderId: string }>({
      parse: (value: any) => ({ ...value, normalized: true }),
    })
    .run(async () => "ok")
    .build();
}

describe("durable: input validated before persist", () => {
  it("start() rejects invalid input without persisting an execution", async () => {
    const store = new MemoryStore();
    const service = new DurableService({
      store,
      queue: new SpyQueue(),
      tasks: [],
    });

    await expect(
      service.start(
        rejectingTask("t-start-invalid"),
        // Invalid at runtime on purpose: untrusted input bypasses types.
        { orderId: 1 } as unknown as { orderId: string },
      ),
    ).rejects.toThrow();

    expect(await store.listExecutions()).toEqual([]);
  });

  it("start() validates before persist without storing a schema projection", async () => {
    const store = new MemoryStore();
    const service = new DurableService({
      store,
      queue: new SpyQueue(),
      tasks: [],
    });

    const executionId = await service.start(normalizingTask("t-start-valid"), {
      orderId: "o1",
    });

    const execution = await store.getExecution(executionId);
    expect(execution?.input).toEqual({ orderId: "o1" });
  });

  it("passes parsed input to custom executors for starts, schedules, and replay", async () => {
    const store = new MemoryStore();
    const task = r
      .task<{ orderId: string }>("custom-executor-input")
      .inputSchema({
        parse: ({ orderId }: { orderId: string }) => ({ orderId }),
      })
      .run(async (input) => input)
      .build();
    const contexts = new AsyncLocalStorage<IDurableContext>();
    const handler = jest.fn(async (input: unknown) => {
      const context = contexts.getStore();
      if (!context) throw new Error("Missing durable context");
      return context.step("save-order", async () => input);
    });
    const service = new DurableService({
      store,
      tasks: [task],
      taskExecutor: createTaskExecutor({ [task.id]: handler }),
      contextProvider: (context, run) => contexts.run(context, run),
    });
    const source = { orderId: "o1", note: "source only" };

    const executionId = await service.start(task, source);
    await service.schedule(task, source, {
      id: "custom-executor-once",
      at: new Date(0),
    });
    const [timer] = await store.getReadyTimers();
    await service.handleTimer(timer);
    const fixture = await new DurableOperator(store).exportReplay(executionId);
    expect(await service.replay(task, fixture)).toMatchObject({
      compatible: true,
    });

    expect(handler.mock.calls).toEqual([
      [{ orderId: "o1" }],
      [{ orderId: "o1" }],
      [{ orderId: "o1" }],
    ]);
    expect((await store.getExecution(executionId))?.input).toEqual(source);
  });

  it("schedule() validates before persist without storing a schema projection", async () => {
    const store = new MemoryStore();
    const service = new DurableService({ store, tasks: [] });

    await service.schedule(
      normalizingTask("t-schedule-valid"),
      { orderId: "o1" },
      { id: "s1", cron: "*/5 * * * *" },
    );

    expect((await store.getSchedule("s1"))?.input).toEqual({ orderId: "o1" });
  });

  it("schedule() rejects invalid input without persisting a schedule", async () => {
    const store = new MemoryStore();
    const service = new DurableService({ store, tasks: [] });

    await expect(
      service.schedule(
        rejectingTask("t-schedule-invalid"),
        // Invalid at runtime on purpose: untrusted input bypasses types.
        { orderId: 1 } as unknown as { orderId: string },
        {
          id: "s1",
          cron: "*/5 * * * *",
        },
      ),
    ).rejects.toThrow();

    expect(await store.getSchedule("s1")).toBeNull();
  });

  it("ensureSchedule() rejects invalid input without persisting a schedule", async () => {
    const store = new MemoryStore();
    const service = new DurableService({ store, tasks: [] });

    await expect(
      service.ensureSchedule(
        rejectingTask("t-ensure-invalid"),
        // Invalid at runtime on purpose: untrusted input bypasses types.
        { orderId: 1 } as unknown as { orderId: string },
        { id: "s1", cron: "*/5 * * * *" },
      ),
    ).rejects.toThrow();

    expect(await store.getSchedule("s1")).toBeNull();
  });
});
