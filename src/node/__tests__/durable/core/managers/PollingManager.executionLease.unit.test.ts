import { MemoryStore } from "../../../../durable/store/MemoryStore";
import {
  AuditLogger,
  PollingManager,
  ScheduleManager,
  TaskRegistry,
} from "../../../../durable/core/managers";
import type { PollingManagerCallbacks } from "../../../../durable/core/managers/PollingManager";
import type { Timer } from "../../../../durable/core/types";

describe("durable polling under execution lease contention", () => {
  it("keeps a retry pending until a dispatch runs under the execution lease", async () => {
    const store = new MemoryStore();
    const taskRegistry = new TaskRegistry();
    const workerId = "timer-worker";
    const processExecution = jest.fn<
      ReturnType<PollingManagerCallbacks["processExecution"]>,
      Parameters<PollingManagerCallbacks["processExecution"]>
    >();
    processExecution.mockResolvedValueOnce("lease-unavailable");
    processExecution.mockResolvedValueOnce(undefined);
    const polling = new PollingManager(
      workerId,
      {},
      store,
      undefined,
      3,
      undefined,
      taskRegistry,
      new AuditLogger({}, store),
      new ScheduleManager(store, taskRegistry),
      { processExecution, kickoffExecution: async () => {} },
    );
    const timer: Timer = {
      id: "step-admission:execution:timer",
      executionId: "execution",
      type: "retry",
      status: "pending",
      fireAt: new Date(0),
    };
    await store.createTimer(timer);

    await polling.handleTimer(timer);

    expect(processExecution).toHaveBeenCalledWith("execution", {
      waitForLease: true,
    });
    expect(await store.getReadyTimers()).toEqual([timer]);

    await store.releaseTimerClaim(timer.id, workerId);
    await polling.handleTimer(timer);

    expect(processExecution).toHaveBeenCalledTimes(2);
    expect(await store.getReadyTimers()).toEqual([]);
  });
});
