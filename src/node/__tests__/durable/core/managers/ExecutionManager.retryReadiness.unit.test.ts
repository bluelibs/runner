import { r, tags } from "../../../..";
import { DurableService } from "../../../../durable/core/DurableService";
import {
  ExecutionStatus,
  TimerStatus,
  TimerType,
  type Timer,
} from "../../../../durable/core/types";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import {
  createTaskExecutor,
  okTask,
  pendingExecution,
  SpyQueue,
} from "../../helpers/DurableService.unit.helpers";

const executionId = "retrying-run";
const delivery = { waitForLease: false, respectRetryBackoff: true } as const;

function setup() {
  const store = new MemoryStore();
  const task = okTask("retrying-task");
  const queue = new SpyQueue();
  const run = jest.fn(async () => "finished");
  const service = new DurableService({
    store,
    tasks: [task],
    queue,
    taskExecutor: createTaskExecutor({ [task.id]: run }),
  });
  const execution = pendingExecution({
    id: executionId,
    workflowKey: task.id,
    status: ExecutionStatus.Retrying,
    attempt: 2,
  });
  const timer = {
    id: "retry:retrying-run:1",
    executionId,
    type: TimerType.Retry,
    status: TimerStatus.Pending,
    fireAt: new Date(Date.now() + 60_000),
  } satisfies Timer;
  return { store, service, queue, run, execution, timer };
}

async function enqueueCommand(
  store: MemoryStore,
  taskKey: string,
  workflowVersion?: number,
) {
  await store.enqueueCommand({
    id: "persisted-command",
    executionId,
    requestedExecutionId: executionId,
    taskKey,
    ...(workflowVersion === undefined ? {} : { workflowVersion }),
    input: undefined,
    status: "pending",
    createdAt: new Date(),
  });
}

describe("durable: advisory queue retry readiness", () => {
  it("observes the persisted retry deadline under the lease, including after operator resume", async () => {
    const { store, service, queue, run, execution, timer } = setup();
    await store.saveExecution(execution);
    await store.createTimer(timer);
    const getTimers = store.getExecutionTimers.bind(store);
    const timersRead = jest
      .spyOn(store, "getExecutionTimers")
      .mockImplementation(async (id) => {
        expect(await store.hasExecutionLease(id)).toBe(true);
        return getTimers(id);
      });

    await service.pauseExecution(executionId);
    await service.resumeExecution(executionId);
    expect(queue.enqueued).toContainEqual({
      type: "execute",
      payload: { executionId },
    });
    await service.processExecution(executionId, delivery);

    expect(timersRead).toHaveBeenCalledWith(executionId);
    expect(run).not.toHaveBeenCalled();
    expect((await store.getExecution(executionId))?.status).toBe(
      ExecutionStatus.Retrying,
    );

    await store.createTimer({ ...timer, fireAt: new Date(Date.now() - 1) });
    await service.processExecution(executionId, delivery);
    expect(run).toHaveBeenCalledTimes(1);
    expect((await store.getExecution(executionId))?.status).toBe(
      ExecutionStatus.Completed,
    );
  });

  it.each([
    [ExecutionStatus.Retrying, "retry:retrying-run:1"],
    [ExecutionStatus.Sleeping, "workflow-admission:retrying-run:parked"],
  ] as const)(
    "drains persisted commands under lease while %s workflow work is delayed",
    async (status, timerId) => {
      const store = new MemoryStore();
      const command = r
        .task("tracked-command")
        .run(async () => "command-result")
        .build();
      const workflow = r
        .task("retrying-with-command")
        .tags([tags.durableWorkflow.with({ commands: [command] })])
        .run(async () => "workflow-result")
        .build();
      const execution = pendingExecution({
        id: executionId,
        workflowKey: workflow.id,
        status,
        attempt: 2,
        maxAttempts: 3,
      });
      const runWorkflow = jest.fn(async () => "workflow-result");
      const runCommand = jest.fn(async () => {
        expect(await store.hasExecutionLease(execution.id)).toBe(true);
        return "command-result";
      });
      const service = new DurableService({
        store,
        tasks: [workflow],
        taskExecutor: createTaskExecutor({
          [workflow.id]: runWorkflow,
          [command.id]: runCommand,
        }),
      });
      const timer = {
        id: timerId,
        executionId,
        type: TimerType.Retry,
        status: TimerStatus.Pending,
        fireAt: new Date(Date.now() + 60_000),
      } satisfies Timer;
      await store.saveExecution(execution);
      await store.createTimer(timer);
      await enqueueCommand(store, command.id);

      await service.processExecution(executionId, delivery);

      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(await store.getCommand("persisted-command")).toMatchObject({
        status: "completed",
        result: "command-result",
      });
      expect(runWorkflow).not.toHaveBeenCalled();
      expect(await store.getExecution(executionId)).toEqual(execution);
      expect(await store.getExecutionTimers(executionId)).toEqual([timer]);
    },
  );

  it.each([
    { workflowKey: "" },
    { workflowKey: "unknown-workflow" },
    { workflowKey: "unknown-workflow", workflowVersion: 5 },
    { inputNeedsValidation: true },
  ])(
    "leaves a delayed unresolved workflow untouched (%p)",
    async (override) => {
      const { store, service, run, execution, timer } = setup();
      const unresolved = { ...execution, ...override };
      await store.saveExecution(unresolved);
      await store.createTimer(timer);
      await enqueueCommand(
        store,
        "not-yet-resolved",
        unresolved.workflowVersion,
      );

      await service.processExecution(executionId, delivery);

      expect(run).not.toHaveBeenCalled();
      expect(await store.getExecution(executionId)).toEqual(unresolved);
      expect(await store.getNextCommand(executionId)).toMatchObject({
        status: "pending",
      });
      expect(await store.getExecutionTimers(executionId)).toHaveLength(2);
    },
  );

  it("uses an existing workflow admission timer without requiring retry metadata", async () => {
    const { store, service, run, execution, timer } = setup();
    await store.saveExecution({
      ...execution,
      status: ExecutionStatus.Pending,
    });
    const admission = {
      ...timer,
      id: `workflow-admission:${executionId}:original`,
    };
    await store.createTimer(admission);

    await service.processExecution(executionId, delivery);
    expect(run).not.toHaveBeenCalled();
    expect(await store.getExecutionTimers(executionId)).toEqual([admission]);

    await store.createTimer({ ...admission, fireAt: new Date() });
    await service.processExecution(executionId, delivery);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(["step-admission", "commands", "signal_resume"])(
    "does not apply workflow timing to a %s timer",
    async (purpose) => {
      const { store, service, run, execution, timer } = setup();
      await store.saveExecution({
        ...execution,
        status: ExecutionStatus.Pending,
      });
      await store.createTimer({
        ...timer,
        id: `${purpose}:${executionId}:other`,
        ...(purpose === "commands" ? { commandWakeup: true } : {}),
      });

      await service.processExecution(executionId, delivery);
      expect(run).toHaveBeenCalledTimes(1);
    },
  );

  it("does not treat a non-retry timer as an admission deadline", async () => {
    const { store, service, run, execution, timer } = setup();
    await store.saveExecution({
      ...execution,
      status: ExecutionStatus.Pending,
    });
    await store.createTimer({
      ...timer,
      id: `workflow-admission:${executionId}:original`,
      type: TimerType.Sleep,
    });

    await service.processExecution(executionId, delivery);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("lets a cancellation settle while an admission delay is pending", async () => {
    const { store, service, run, execution, timer } = setup();
    await store.saveExecution({
      ...execution,
      status: ExecutionStatus.Cancelling,
      cancelRequestedAt: new Date(),
    });
    await store.createTimer({
      ...timer,
      id: `workflow-admission:${executionId}:original`,
    });

    await service.processExecution(executionId, delivery);

    expect(run).not.toHaveBeenCalled();
    expect((await store.getExecution(executionId))?.status).toBe(
      ExecutionStatus.Cancelled,
    );
  });

  it.each(["removed", "unrelated", "fired", "legacy", "pending"] as const)(
    "allows eligible work when the previous retry timer is %s",
    async (state) => {
      const { store, service, run, execution, timer } = setup();
      await store.saveExecution({
        ...execution,
        status:
          state === "pending" ? ExecutionStatus.Pending : execution.status,
      });
      if (state === "unrelated") {
        await store.createTimer({ ...timer, id: "retry:retrying-run:2" });
      }
      if (state === "fired") {
        jest
          .spyOn(store, "getExecutionTimers")
          .mockResolvedValue([{ ...timer, status: TimerStatus.Fired }]);
      }
      if (state === "legacy") {
        Reflect.set(store, "getExecutionTimers", undefined);
      }

      await service.processExecution(executionId, delivery);

      expect(run).toHaveBeenCalledTimes(1);
    },
  );
});
