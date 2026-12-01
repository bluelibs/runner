import { Logger } from "../../../../../models/Logger";
import {
  AuditLogger,
  PollingManager,
  ScheduleManager,
  TaskRegistry,
} from "../../../../durable/core/managers";
import {
  handleSignalTimeoutTimer,
  handleSleepTimer,
} from "../../../../durable/core/managers/PollingManager.timerHandlers";
import { ExecutionStatus, TimerType } from "../../../../durable/core/types";
import { MemoryStore } from "../../../../durable/store/MemoryStore";

function createSilentLogger(): Logger {
  return new Logger({
    printThreshold: null,
    printStrategy: "pretty",
    bufferLogs: false,
  });
}

describe("durable: PollingManager timer efficiency guards (unit)", () => {
  it("reads execution only once when auditing sleep completion", async () => {
    const store = new MemoryStore();
    const auditLogger = new AuditLogger({ enabled: true }, store);
    const getExecution = jest.spyOn(store, "getExecution");
    const now = new Date();

    await store.saveExecution({
      id: "e-sleep-audit",
      workflowKey: "wf",
      input: undefined,
      status: ExecutionStatus.Sleeping,
      current: {
        kind: "sleep",
        stepId: "__sleep:0",
        startedAt: now,
        waitingFor: {
          type: "sleep",
          params: { fireAtMs: now.getTime(), timerId: "sleep:e:0" },
        },
      },
      attempt: 3,
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now,
    });
    await store.saveStepResult({
      executionId: "e-sleep-audit",
      stepId: "__sleep:0",
      result: {
        state: "sleeping",
        timerId: "sleep:e:0",
        fireAtMs: now.getTime(),
      },
      completedAt: now,
    });

    await expect(
      handleSleepTimer({
        store,
        auditLogger,
        timer: {
          id: "sleep:e:0",
          type: TimerType.Sleep,
          executionId: "e-sleep-audit",
          stepId: "__sleep:0",
          fireAt: now,
          status: "pending",
        },
      }),
    ).resolves.toBe(true);

    expect(getExecution).toHaveBeenCalledTimes(1);
    expect(await store.listAuditEntries("e-sleep-audit")).toEqual([
      expect.objectContaining({
        kind: "sleep_completed",
        workflowKey: "wf",
        attempt: 3,
      }),
    ]);
  });

  it("skips signal lock acquisition when pre-read shows completed or mismatched timer", async () => {
    const store = new MemoryStore();
    const logger = createSilentLogger();
    const acquireLock = jest.spyOn(store, "acquireLock");
    const now = new Date();

    await store.saveStepResult({
      executionId: "e-done",
      stepId: "__signal:paid",
      result: { state: "completed", payload: { ok: true } },
      completedAt: now,
    });

    await expect(
      handleSignalTimeoutTimer({
        store,
        logger,
        timer: {
          id: "sig-timer-1",
          type: TimerType.SignalTimeout,
          executionId: "e-done",
          stepId: "__signal:paid",
          fireAt: now,
          status: "pending",
        },
      }),
    ).resolves.toBeNull();

    await store.saveStepResult({
      executionId: "e-stale",
      stepId: "__signal:paid",
      result: { state: "waiting", signalId: "paid", timerId: "sig-timer-new" },
      completedAt: now,
    });

    await expect(
      handleSignalTimeoutTimer({
        store,
        logger,
        timer: {
          id: "sig-timer-old",
          type: TimerType.SignalTimeout,
          executionId: "e-stale",
          stepId: "__signal:paid",
          fireAt: now,
          status: "pending",
        },
      }),
    ).resolves.toBeNull();

    expect(acquireLock).not.toHaveBeenCalled();
  });

  it("rechecks waiting status and timerId inside the signal lock on concurrent changes", async () => {
    const store = new MemoryStore();
    const logger = createSilentLogger();
    const now = new Date();

    const completedRace = jest
      .spyOn(store, "getStepResult")
      .mockResolvedValueOnce({
        executionId: "e-race-1",
        stepId: "__signal:paid",
        result: { state: "waiting", signalId: "paid", timerId: "t-race-1" },
        completedAt: now,
      })
      .mockResolvedValueOnce({
        executionId: "e-race-1",
        stepId: "__signal:paid",
        result: { state: "completed", payload: 1 },
        completedAt: now,
      });

    await expect(
      handleSignalTimeoutTimer({
        store,
        logger,
        timer: {
          id: "t-race-1",
          type: TimerType.SignalTimeout,
          executionId: "e-race-1",
          stepId: "__signal:paid",
          fireAt: now,
          status: "pending",
        },
      }),
    ).resolves.toBeNull();
    expect(completedRace).toHaveBeenCalledTimes(2);
    completedRace.mockRestore();

    const timerIdRace = jest
      .spyOn(store, "getStepResult")
      .mockResolvedValueOnce({
        executionId: "e-race-2",
        stepId: "__signal:paid",
        result: { state: "waiting", signalId: "paid", timerId: "t-race-2" },
        completedAt: now,
      })
      .mockResolvedValueOnce({
        executionId: "e-race-2",
        stepId: "__signal:paid",
        result: { state: "waiting", signalId: "paid", timerId: "t-newer" },
        completedAt: now,
      });

    await expect(
      handleSignalTimeoutTimer({
        store,
        logger,
        timer: {
          id: "t-race-2",
          type: TimerType.SignalTimeout,
          executionId: "e-race-2",
          stepId: "__signal:paid",
          fireAt: now,
          status: "pending",
        },
      }),
    ).resolves.toBeNull();
    expect(timerIdRace).toHaveBeenCalledTimes(2);
  });

  it("reads execution only once when PollingManager audits signal timeout", async () => {
    const store = new MemoryStore();
    const taskRegistry = new TaskRegistry();
    const auditLogger = new AuditLogger({ enabled: true }, store);
    const scheduleManager = new ScheduleManager(store, taskRegistry);
    const manager = new PollingManager(
      "worker-1",
      { pollIntervalMs: 100 },
      store,
      undefined,
      3,
      undefined,
      taskRegistry,
      auditLogger,
      scheduleManager,
      {
        processExecution: jest.fn(async () => {}),
        kickoffExecution: jest.fn(async () => {}),
      },
      createSilentLogger(),
    );
    const getExecution = jest.spyOn(store, "getExecution");
    const now = new Date();

    await store.saveExecution({
      id: "e-sig-audit",
      workflowKey: "wf",
      input: undefined,
      status: ExecutionStatus.Sleeping,
      current: {
        kind: "waitForSignal",
        stepId: "__signal:paid",
        startedAt: now,
        waitingFor: {
          type: "signal",
          params: { signalId: "paid", timerId: "sig-audit-t1" },
        },
      },
      attempt: 2,
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now,
    });
    await store.saveStepResult({
      executionId: "e-sig-audit",
      stepId: "__signal:paid",
      result: { state: "waiting", signalId: "paid", timerId: "sig-audit-t1" },
      completedAt: now,
    });

    await manager.handleTimer({
      id: "sig-audit-t1",
      type: TimerType.SignalTimeout,
      executionId: "e-sig-audit",
      stepId: "__signal:paid",
      fireAt: now,
      status: "pending",
    });

    expect(getExecution).toHaveBeenCalledTimes(1);
    expect(await store.listAuditEntries("e-sig-audit")).toEqual([
      expect.objectContaining({
        kind: "signal_timed_out",
        workflowKey: "wf",
        attempt: 2,
        signalId: "paid",
      }),
    ]);
  });

  it("uses store.commitSleepTimer fast path across stale, unaudited, and audited branches", async () => {
    const now = new Date();
    const baseStore = new MemoryStore();
    const timer = {
      id: "sleep:e:0",
      type: TimerType.Sleep,
      executionId: "e-fast",
      stepId: "__sleep:0",
      fireAt: now,
      status: "pending" as const,
    };

    const staleStore = Object.assign(Object.create(baseStore), {
      commitSleepTimer: jest.fn(async () => ({
        completed: false,
        execution: null,
      })),
    });
    await expect(
      handleSleepTimer({
        store: staleStore,
        auditLogger: new AuditLogger({}, staleStore),
        timer,
      }),
    ).resolves.toBe(false);

    const unauditedStore = Object.assign(Object.create(baseStore), {
      commitSleepTimer: jest.fn(async () => ({
        completed: true,
        execution: null,
      })),
    });
    await expect(
      handleSleepTimer({
        store: unauditedStore,
        auditLogger: new AuditLogger({ enabled: false }, unauditedStore),
        timer,
      }),
    ).resolves.toBe(true);

    const auditedNullExecStore = new MemoryStore();
    const commitSleepNull = jest.fn(async () => ({
      completed: true,
      execution: null,
    }));
    Object.assign(auditedNullExecStore, { commitSleepTimer: commitSleepNull });
    await expect(
      handleSleepTimer({
        store: auditedNullExecStore,
        auditLogger: new AuditLogger({ enabled: true }, auditedNullExecStore),
        timer,
      }),
    ).resolves.toBe(true);
    expect(await auditedNullExecStore.listAuditEntries("e-fast")).toEqual([
      expect.objectContaining({
        kind: "sleep_completed",
        workflowKey: undefined,
        attempt: 0,
      }),
    ]);

    const auditedWithExecStore = new MemoryStore();
    Object.assign(auditedWithExecStore, {
      commitSleepTimer: jest.fn(async () => ({
        completed: true,
        execution: {
          id: "e-fast",
          workflowKey: "wf-fast",
          input: undefined,
          status: ExecutionStatus.Sleeping,
          attempt: 4,
          maxAttempts: 5,
          createdAt: now,
          updatedAt: now,
        },
      })),
    });
    await expect(
      handleSleepTimer({
        store: auditedWithExecStore,
        auditLogger: new AuditLogger({ enabled: true }, auditedWithExecStore),
        timer,
      }),
    ).resolves.toBe(true);
    expect(await auditedWithExecStore.listAuditEntries("e-fast")).toEqual([
      expect.objectContaining({
        kind: "sleep_completed",
        workflowKey: "wf-fast",
        attempt: 4,
      }),
    ]);
  });
});
