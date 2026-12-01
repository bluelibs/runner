import { randomUUID } from "node:crypto";
import { RedisStore } from "../../../durable/store/RedisStore";
import {
  ExecutionStatus,
  TimerStatus,
  TimerType,
  type Execution,
  type StepResult,
} from "../../../durable/core/types";

const redisUrl =
  process.env.REAL_INFRASTRUCTURE_REDIS_URL ??
  process.env.DURABLE_TEST_REDIS_URL ??
  "redis://localhost:6379";
const shouldRun = process.env.REAL_INFRASTRUCTURE_FAULT_INTEGRATION === "1";

// Shapes Lua's cjson cannot round-trip: empty arrays and full-precision floats.
const payload = { items: [], ratio: 0.1 + 0.2, nested: { list: [[]] } };
const record = (id: string) => ({ id, payload, receivedAt: new Date(0) });

function execution(id: string, status: ExecutionStatus): Execution {
  const now = new Date();
  return {
    id,
    workflowKey: "wf",
    input: undefined,
    status,
    attempt: 1,
    maxAttempts: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function completedStep(stepId: string, result: unknown): StepResult {
  return { executionId: "e1", stepId, result, completedAt: new Date(0) };
}

(shouldRun ? describe : describe.skip)(
  "durable: RedisStore real signal payload fidelity",
  () => {
    let store: RedisStore;
    beforeEach(() => {
      store = new RedisStore({
        redis: redisUrl,
        prefix: `runner:real-signal-payloads:${randomUUID()}:`,
      });
    });
    afterEach(async () => await store.dispose());

    it("keeps queued, history and consumed payloads exact", async () => {
      await store.bufferSignalRecord("e1", "paid", record("r1"));
      await store.bufferSignalRecord("e1", "paid", record("r2"));
      await store.appendSignalRecord("e1", "paid", record("r3"));

      const state = await store.getSignalState("e1", "paid");
      expect(state?.queued).toEqual([record("r1"), record("r2")]);
      expect(state?.history[2]).toEqual(record("r3"));
      await expect(
        store.consumeQueuedSignalRecord("e1", "paid"),
      ).resolves.toEqual(record("r1"));

      const step = completedStep("__signal:paid", { state: "completed" });
      await expect(store.consumeBufferedSignalForStep(step)).resolves.toEqual(
        record("r2"),
      );
      expect(
        (await store.getStepResult("e1", "__signal:paid"))?.result,
      ).toEqual({ state: "completed", payload });
    });

    it("keeps the waiter and journal unchanged after an execution closes", async () => {
      await store.saveExecution(
        execution("e1", ExecutionStatus.ContinuedAsNew),
      );
      const stepId = "__signal:paid";
      await store.saveStepResult(
        completedStep(stepId, { state: "waiting", signalId: "paid" }),
      );
      await store.upsertSignalWaiter({
        executionId: "e1",
        signalId: "paid",
        stepId,
        sortKey: "a",
      });

      await expect(
        store.commitSignalDelivery({
          executionId: "e1",
          signalId: "paid",
          stepId,
          stepResult: completedStep(stepId, { state: "completed", payload }),
          signalRecord: record("post-close"),
        }),
      ).resolves.toBe(false);
      expect(await store.getSignalState("e1", "paid")).toBeNull();
      expect((await store.peekNextSignalWaiter("e1", "paid"))?.stepId).toBe(
        stepId,
      );
    });

    it("keeps delivered payloads exact across delivery and continuation", async () => {
      await store.saveExecution(execution("e1", ExecutionStatus.Running));
      await store.saveStepResult(
        completedStep("__signal:paid", { state: "waiting", signalId: "paid" }),
      );
      await store.upsertSignalWaiter({
        executionId: "e1",
        signalId: "paid",
        stepId: "__signal:paid",
        sortKey: "a",
      });
      const timeout = {
        id: "signal-timeout",
        executionId: "e1",
        type: TimerType.SignalTimeout,
        fireAt: new Date(0),
        status: TimerStatus.Pending,
      };
      const wakeup = {
        ...timeout,
        id: "signal_resume:e1:__signal:paid",
        type: TimerType.Retry,
      };
      await store.createTimer(timeout);
      expect(await store.getExecutionTimers("e1")).toEqual([timeout]);
      const delivery = {
        executionId: "e1",
        signalId: "paid",
        stepId: "__signal:paid",
        stepResult: completedStep("__signal:paid", {
          state: "completed",
          payload,
        }),
        signalRecord: record("r1"),
        timerId: timeout.id,
      };
      await expect(
        store.commitSignalDeliveryAndWake(delivery, wakeup),
      ).resolves.toBe(true);
      await expect(
        store.commitSignalDeliveryAndWake(delivery, { ...wakeup, id: "stale" }),
      ).resolves.toBe(false);
      expect(await store.getExecutionTimers("e1")).toEqual([wakeup]);
      expect(await store.getReadyTimers(new Date(0))).toEqual([wakeup]);
      expect(
        (await store.getStepResult("e1", "__signal:paid"))?.result,
      ).toEqual({ state: "completed", payload });

      await store.bufferSignalRecord("e1", "paid", record("r2"));
      await store.createContinuedExecution({
        priorExecution: {
          ...execution("e1", ExecutionStatus.ContinuedAsNew),
          continuedAsExecutionId: "e2",
        },
        successorExecution: execution("e2", ExecutionStatus.Pending),
      });
      await expect(
        store.consumeQueuedSignalRecord("e2", "paid"),
      ).resolves.toEqual(record("r2"));
    });

    it("keeps a child result exact when completing an execution waiter", async () => {
      const stepId = "__execution:child";
      await store.saveStepResult(
        completedStep(stepId, { state: "waiting", targetExecutionId: "child" }),
      );
      await store.upsertExecutionWaiter({
        executionId: "e1",
        targetExecutionId: "child",
        stepId,
      });
      const result = {
        state: "completed",
        targetExecutionId: "child",
        payload,
      };
      await expect(
        store.commitExecutionWaiterCompletion({
          targetExecutionId: "child",
          executionId: "e1",
          stepId,
          stepResult: completedStep(stepId, result),
        }),
      ).resolves.toBe(true);
      expect((await store.getStepResult("e1", stepId))?.result).toEqual(result);
    });
  },
);
