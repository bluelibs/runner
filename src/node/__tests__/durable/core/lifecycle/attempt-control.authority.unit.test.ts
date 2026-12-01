import { Logger } from "../../../../../models/Logger";
import { MemoryEventBus } from "../../../../durable/bus/MemoryEventBus";
import { AttemptCancellationController } from "../../../../durable/core/managers/AttemptCancellationController";
import {
  publishExecutionCancellationRequested,
  publishExecutionPauseRequested,
} from "../../../../durable/core/managers/ExecutionManager.cancellation";
import {
  ExecutionStatus,
  type Execution,
} from "../../../../durable/core/types";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import { waitUntil } from "../../../../durable/test-utils";

function setup() {
  const store = new MemoryStore();
  const logger = new Logger({
    printThreshold: null,
    printStrategy: "pretty",
    bufferLogs: false,
  });
  const eventBus = new MemoryEventBus({ logger });
  const controller = new AttemptCancellationController({
    store,
    logger,
    liveCancellationEventBus: eventBus,
  });
  const execution = {
    id: "workflow-attempt",
    workflowKey: "runner-workflow",
    input: undefined,
    status: ExecutionStatus.Running,
    attempt: 1,
    maxAttempts: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  } satisfies Execution;
  const notice = {
    eventBus,
    executionId: execution.id,
    reason: "advisory",
  };
  return { store, controller, execution, notice, logger };
}

describe("durable attempt control authority", () => {
  it("keeps running when a control notice has no persisted state change", async () => {
    const { store, controller, execution, notice } = setup();
    await store.saveExecution(execution);
    await controller.startListener();
    const read = jest.spyOn(store, "getExecution");
    await publishExecutionCancellationRequested(notice);
    expect(read).not.toHaveBeenCalled();

    const attempt = await controller.registerAttemptCancellation({
      executionId: execution.id,
    });
    try {
      await publishExecutionPauseRequested({
        ...notice,
        pause: { reason: notice.reason },
      });
      await publishExecutionCancellationRequested(notice);

      expect(attempt.signal.aborted).toBe(false);
    } finally {
      attempt.stop();
      await controller.stopListener();
    }
  });

  it("drops a pending control read for a retired attempt", async () => {
    const { store, controller, execution, notice } = setup();
    await store.saveExecution(execution);
    await controller.startListener();
    const original = await controller.registerAttemptCancellation({
      executionId: execution.id,
    });
    let finishRead!: (row: Execution) => void;
    const pendingRead = new Promise<Execution>((resolve) => {
      finishRead = resolve;
    });
    const read = jest.spyOn(store, "getExecution");
    read.mockReturnValueOnce(pendingRead);
    const publishing = publishExecutionCancellationRequested(notice);

    original.stop();
    const replacement = await controller.registerAttemptCancellation({
      executionId: execution.id,
    });
    try {
      finishRead({
        ...execution,
        status: ExecutionStatus.Cancelling,
        cancelRequestedAt: new Date(),
      });
      await publishing;

      expect(replacement.signal.aborted).toBe(false);
    } finally {
      replacement.stop();
      await controller.stopListener();
    }
  });

  it("coalesces overlapping notices and follows up after a stale read", async () => {
    const { store, controller, execution, notice } = setup();
    await store.saveExecution(execution);
    await controller.startListener();
    const attempt = await controller.registerAttemptCancellation({
      executionId: execution.id,
    });
    let finishRead!: (row: Execution) => void;
    const pendingRead = new Promise<Execution>((resolve) => {
      finishRead = resolve;
    });
    const read = jest.spyOn(store, "getExecution");
    read.mockReturnValueOnce(pendingRead);
    const publishing = publishExecutionCancellationRequested(notice);

    try {
      await store.updateExecution(execution.id, {
        status: ExecutionStatus.Cancelling,
        cancelRequestedAt: new Date(),
      });
      const readsBeforeNotices = read.mock.calls.length;
      await Promise.all(
        Array.from({ length: 10 }, () =>
          publishExecutionCancellationRequested(notice),
        ),
      );
      expect(read).toHaveBeenCalledTimes(readsBeforeNotices);

      finishRead(execution);
      await publishing;
      expect(attempt.signal.aborted).toBe(false);
      await publishExecutionCancellationRequested(notice);
      expect(read).toHaveBeenCalledTimes(readsBeforeNotices);
      await waitUntil(() => attempt.signal.aborted, {
        timeoutMs: 2000,
        intervalMs: 25,
      });
      expect(read).toHaveBeenCalledTimes(readsBeforeNotices + 1);
    } finally {
      finishRead(execution);
      await publishing;
      attempt.stop();
      await controller.stopListener();
    }
  });

  it.each(["retired", "aborted"])(
    "does not arm fallback polling after an attempt is %s",
    async (state) => {
      const { store, controller, execution, notice } = setup();
      await store.saveExecution(execution);
      await controller.startListener();
      const attempt = await controller.registerAttemptCancellation({
        executionId: execution.id,
      });
      let failRead!: (error: Error) => void;
      const readFailure = new Promise<never>((_, reject) => {
        failRead = reject;
      });
      const read = jest.spyOn(store, "getExecution");
      read.mockReturnValueOnce(readFailure);
      jest.useFakeTimers();
      const publishing = publishExecutionCancellationRequested(notice);

      try {
        if (state === "retired") {
          attempt.stop();
        } else {
          controller.abortActiveAttempt(execution.id, "local cancellation");
        }
        failRead(new Error("delayed store failure"));
        await publishing;
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
        attempt.stop();
        await controller.stopListener();
      }
    },
  );

  it("reuses the poller started while the registration warning is pending", async () => {
    const { store, controller, execution, notice, logger } = setup();
    await store.saveExecution(execution);
    await controller.startListener();

    let finishWarning!: () => void;
    const pendingWarning = new Promise<void>((resolve) => {
      finishWarning = resolve;
    });
    let startedWarning!: () => void;
    const warningStarted = new Promise<void>((resolve) => {
      startedWarning = resolve;
    });
    jest.spyOn(logger, "warn").mockImplementationOnce(async () => {
      startedWarning();
      await pendingWarning;
    });
    jest
      .spyOn(store, "getExecution")
      .mockRejectedValueOnce(new Error("registration read unavailable"))
      .mockRejectedValueOnce(new Error("notice read unavailable"));

    jest.useFakeTimers();
    const registering = controller.registerAttemptCancellation({
      executionId: execution.id,
    });
    try {
      await warningStarted;
      await publishExecutionCancellationRequested(notice);
      expect(jest.getTimerCount()).toBe(1);

      finishWarning();
      const attempt = await registering;
      expect(jest.getTimerCount()).toBe(1);
      attempt.stop();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      finishWarning();
      (await registering).stop();
      jest.useRealTimers();
      await controller.stopListener();
    }
  });

  it("keeps polling for legitimate control when reading a live wakeup fails", async () => {
    const { store, controller, execution, notice } = setup();
    await store.saveExecution(execution);
    await controller.startListener();
    const attempt = await controller.registerAttemptCancellation({
      executionId: execution.id,
    });

    try {
      await store.updateExecution(execution.id, {
        status: ExecutionStatus.Cancelling,
        cancelRequestedAt: new Date(),
        error: { message: "authoritative cancellation" },
      });
      jest
        .spyOn(store, "getExecution")
        .mockRejectedValueOnce(new Error("transient store read failure"));
      await publishExecutionCancellationRequested(notice);
      await waitUntil(() => attempt.signal.aborted, {
        timeoutMs: 2000,
        intervalMs: 25,
      });

      expect(attempt.signal.reason).toBe("authoritative cancellation");
    } finally {
      attempt.stop();
      await controller.stopListener();
    }
  });
});
