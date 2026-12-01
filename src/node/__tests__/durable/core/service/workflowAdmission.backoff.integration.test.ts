import { r } from "../../../..";
import { DurableService } from "../../../../durable/core/DurableService";
import { DurableWorker } from "../../../../durable/core/DurableWorker";
import { createExecutionLockState } from "../../../../durable/core/managers/ExecutionManager.locking";
import { WorkflowAdmissionController } from "../../../../durable/core/managers/WorkflowAdmissionController";
import type { Timer } from "../../../../durable/core/types";
import { MemoryQueue } from "../../../../durable/queue/MemoryQueue";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import { durableWorkflowTag } from "../../../../durable/tags/durableWorkflow.tag";
import {
  createTaskExecutor,
  pendingExecution,
} from "../../helpers/DurableService.unit.helpers";

class ManualAdvisoryQueue extends MemoryQueue {
  readonly isAdvisoryDispatch = true;

  protected override scheduleProcessing(): void {}

  async deliver(): Promise<void> {
    await this.processNext();
  }
}

describe("durable workflow admission backoff", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each(["inline", "queued"])(
    "carries capped retry metadata across %s dispatchers without consuming workflow attempts",
    async (delivery) => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      jest.spyOn(Math, "random").mockReturnValue(0.5);

      const store = new MemoryStore();
      const queue =
        delivery === "queued" ? new ManualAdvisoryQueue() : undefined;
      const task = r
        .task("limited")
        .tags([durableWorkflowTag.with({ concurrency: 1 })])
        .run(async () => "finished")
        .build();
      const runTask = jest.fn(async () => "finished");
      const config = {
        store,
        queue,
        tasks: [task],
        taskExecutor: createTaskExecutor({ [task.id]: runTask }),
      };
      const execution = pendingExecution({ workflowKey: task.id });
      await store.saveExecution(execution);
      const holder = await new WorkflowAdmissionController(store).tryAdmit({
        task,
        workflowKey: task.id,
        executionLockState: createExecutionLockState(),
      });
      if (holder.kind !== "admitted")
        throw new Error("Initial slot unavailable");

      async function dispatch(timer: Timer) {
        jest.setSystemTime(timer.fireAt);
        const publisher = new DurableService(config);
        if (!queue) {
          await publisher.handleTimer(timer);
          return;
        }

        const worker = new DurableWorker(new DurableService(config), queue);
        await worker.start();
        try {
          await publisher.handleTimer(timer);
          await queue.deliver();
        } finally {
          await worker.stop();
        }
      }

      try {
        await new DurableService(config).processExecution(execution.id);
        for (const [level, delay] of [
          [1, 100],
          [2, 175],
          [3, 350],
          [4, 700],
          [4, 875],
          [4, 875],
        ]) {
          const timers = await store.getExecutionTimers(execution.id);
          expect(timers).toHaveLength(1);
          const [timer] = timers;
          expect(timer).toMatchObject({
            type: "retry",
            workflowAdmissionRetry: level,
            fireAt: new Date(Date.now() + delay),
          });
          expect(await store.getExecution(execution.id)).toMatchObject({
            status: "pending",
            attempt: 1,
          });
          expect(runTask).not.toHaveBeenCalled();
          if (queue) {
            await new DurableService(config).processExecution(execution.id, {
              waitForLease: false,
              respectRetryBackoff: true,
            });
            expect(await store.getExecutionTimers(execution.id)).toEqual([
              timer,
            ]);
          }
          await dispatch(timer);
        }
      } finally {
        await holder.release();
      }

      const [timer] = await store.getExecutionTimers(execution.id);
      await dispatch(timer);
      expect(runTask).toHaveBeenCalledTimes(1);
      expect(await store.getExecution(execution.id)).toMatchObject({
        status: "completed",
        attempt: 1,
      });
      expect(await store.getExecutionTimers(execution.id)).toEqual([]);
    },
  );
});
