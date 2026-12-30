import {
  ExecutionStatus,
  ScheduleStatus,
  ScheduleType,
  TimerStatus,
  TimerType,
} from "../../../durable/core/types";
import {
  contractT0,
  makeSqlExecution,
  type SqlContractFactory,
} from "./sqlStoreContract.exec.helpers";
import { registerSqlCommandsLocksContractTests } from "./sqlStoreContract.commandsLocks.helpers";

export function registerSqlTimersAndCommandsContractTests(
  label: string,
  factory: SqlContractFactory,
): void {
  describe(`${label}: timers and schedules`, () => {
    it("claims a large batch in due order while excluding live claims", async () => {
      const store = await factory.createStore({ namespace: "batched-claims" });
      const dueIds = Array.from({ length: 258 }, (_, index) =>
        String(index).padStart(3, "0"),
      );
      try {
        for (const id of dueIds.slice().reverse()) {
          await store.createTimer({
            id,
            type: TimerType.Sleep,
            fireAt: contractT0,
            status: TimerStatus.Pending,
          });
        }
        await expect(store.claimTimer!("001", "first", 60_000)).resolves.toBe(
          true,
        );
        const claimed = await store.claimReadyTimers(
          contractT0,
          dueIds.length,
          "second",
          60_000,
        );
        expect(claimed.map((timer) => timer.id)).toEqual(
          dueIds.filter((id) => id !== "001"),
        );
        await expect(
          store.renewTimerClaim!("001", "first", 60_000),
        ).resolves.toBe(true);
      } finally {
        await store.dispose!();
      }
    });

    it("claims ready timers by execution priority before due time", async () => {
      const store = await factory.createStore({ namespace: "priority-claims" });
      try {
        await store.saveExecution(
          makeSqlExecution("priority-low", { priority: -5 }),
        );
        await store.saveExecution(
          makeSqlExecution("priority-high", { priority: 10 }),
        );
        await store.createTimer({
          id: "priority-low-timer",
          executionId: "priority-low",
          type: TimerType.Retry,
          fireAt: new Date(contractT0.getTime() + 1_000),
          status: TimerStatus.Pending,
        });
        await store.createTimer({
          id: "priority-high-timer",
          executionId: "priority-high",
          type: TimerType.Retry,
          fireAt: new Date(contractT0.getTime() + 2_000),
          status: TimerStatus.Pending,
        });
        const now = new Date(contractT0.getTime() + 2_000);
        expect(
          (await store.getReadyTimers(now)).map((timer) => timer.id),
        ).toEqual(["priority-high-timer", "priority-low-timer"]);

        const claimed = await store.claimReadyTimers(
          now,
          1,
          "priority-worker",
          5_000,
        );
        expect(claimed.map((timer) => timer.id)).toEqual([
          "priority-high-timer",
        ]);
      } finally {
        await store.dispose!();
      }
    });

    it("handles timers, claims, and schedules", async () => {
      const store = await factory.createStore({ namespace: "coord-ops" });
      try {
        await store.createTimer({
          id: "tm1",
          executionId: "ex",
          type: TimerType.Sleep,
          fireAt: contractT0,
          status: TimerStatus.Pending,
        });
        expect(await store.getExecutionTimers!("ex")).toHaveLength(1);
        expect(
          await store.claimReadyTimers(
            new Date(contractT0.getTime() + 1_000),
            0,
            "w1",
            5_000,
          ),
        ).toEqual([]);
        expect(
          await store.claimReadyTimers(
            new Date(contractT0.getTime() + 1_000),
            5,
            "w1",
            5_000,
          ),
        ).toHaveLength(1);
        expect(
          await store.claimReadyTimers(
            new Date(contractT0.getTime() + 1_000),
            5,
            "w2",
            5_000,
          ),
        ).toEqual([]);
        expect(await store.claimTimer!("tm1", "w2", 5_000)).toBe(false);
        expect(await store.renewTimerClaim!("tm1", "w2", 5_000)).toBe(false);
        expect(await store.renewTimerClaim!("tm1", "w1", 5_000)).toBe(true);
        expect(await store.releaseTimerClaim!("tm1", "w2")).toBe(false);
        expect(await store.releaseTimerClaim!("tm1", "w1")).toBe(true);
        expect(await store.claimTimer!("tm2", "w1", 5_000)).toBe(true);
        expect(await store.finalizeClaimedTimer!("tm2", "w2")).toBe(false);
        expect(await store.finalizeClaimedTimer!("tm2", "w1")).toBe(true);
        expect(
          await store.getReadyTimers(new Date(contractT0.getTime() + 1_000)),
        ).toHaveLength(1);
        await store.markTimerFired("missing");
        await store.markTimerFired("tm1");
        expect(await store.getReadyTimers(contractT0)).toEqual([]);
        expect(await store.getReadyTimers()).toEqual([]);
        await store.deleteTimer("tm1");

        const sched = {
          id: "sc1",
          workflowKey: "wf",
          type: ScheduleType.Interval,
          pattern: "1000",
          input: {},
          status: ScheduleStatus.Active,
          createdAt: contractT0,
          updatedAt: contractT0,
        };
        await store.createSchedule(sched);
        expect(await store.getSchedule("missing")).toBeNull();
        expect((await store.getSchedule("sc1"))?.id).toBe("sc1");
        await store.updateSchedule("missing", {
          status: ScheduleStatus.Paused,
        });
        await store.updateSchedule("sc1", { status: ScheduleStatus.Paused });
        await expect(
          store.updateSchedule("sc1", { id: "renamed" } as never),
        ).rejects.toThrow(/schedule id/i);
        await store.saveScheduleWithTimer(
          { ...sched, status: ScheduleStatus.Active },
          {
            id: "sched:sc1",
            scheduleId: "sc1",
            type: TimerType.Scheduled,
            fireAt: contractT0,
            status: TimerStatus.Pending,
          },
        );
        expect(await store.listSchedules()).toHaveLength(1);
        expect(await store.listActiveSchedules()).toHaveLength(1);
        await store.deleteSchedule("sc1");
      } finally {
        await store.dispose!();
      }
    });

    it("atomically commits sleep timers and clears matching sleeping current", async () => {
      const store = await factory.createStore({ namespace: "commit-sleep" });
      try {
        await expect(
          store.commitSleepTimer!({
            executionId: "missing-step-exec",
            stepId: "__sleep:0",
            timerId: "t-missing",
            completedAt: contractT0,
          }),
        ).resolves.toEqual({ completed: false, execution: null });

        await store.saveExecution(
          makeSqlExecution("ex-sleep", {
            status: ExecutionStatus.Sleeping,
            current: {
              kind: "sleep",
              stepId: "__sleep:0",
              startedAt: contractT0,
              waitingFor: {
                type: "sleep",
                params: { fireAtMs: 1_000, timerId: "sleep:ex:0" },
              },
            },
          }),
        );
        await store.saveStepResult({
          executionId: "ex-sleep",
          stepId: "__sleep:0",
          result: {
            state: "sleeping",
            timerId: "sleep:ex:0",
            fireAtMs: 1_000,
          },
          completedAt: contractT0,
        });

        await expect(
          store.commitSleepTimer!({
            executionId: "ex-sleep",
            stepId: "__sleep:0",
            timerId: "wrong-timer",
            completedAt: contractT0,
          }),
        ).resolves.toEqual({ completed: false, execution: null });

        const committed = await store.commitSleepTimer!({
          executionId: "ex-sleep",
          stepId: "__sleep:0",
          timerId: "sleep:ex:0",
          completedAt: new Date(contractT0.getTime() + 500),
        });
        expect(committed.completed).toBe(true);
        expect(committed.execution?.current).toBeUndefined();
        expect((await store.getExecution("ex-sleep"))?.current).toBeUndefined();
        expect(
          (await store.getExecutionState?.("ex-sleep"))?.current,
        ).toBeUndefined();
        expect(
          (await store.getStepResult("ex-sleep", "__sleep:0"))?.result,
        ).toEqual({ state: "completed" });

        // Missing or non-sleeping execution still commits the step cleanly.
        await store.saveStepResult({
          executionId: "ex-missing",
          stepId: "__sleep:1",
          result: {
            state: "sleeping",
            timerId: "sleep:ex:1",
            fireAtMs: 1_000,
          },
          completedAt: contractT0,
        });
        await expect(
          store.commitSleepTimer!({
            executionId: "ex-missing",
            stepId: "__sleep:1",
            timerId: "sleep:ex:1",
            completedAt: contractT0,
          }),
        ).resolves.toEqual({ completed: true, execution: null });
      } finally {
        await store.dispose!();
      }
    });
  });

  registerSqlCommandsLocksContractTests(label, factory);
}
