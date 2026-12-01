import type { IDurableStore, SignalDeliveryCommit } from "../interfaces/store";
import type { ITask } from "../../../../types/task";
import type { Logger } from "../../../../models/Logger";
import {
  type DurableSignalRecord,
  type Timer,
  ExecutionStatus,
  TimerStatus,
  TimerType,
  isExecutionTerminal,
} from "../types";
import { getDeclaredDurableWorkflowSignalIds } from "../../tags/durableWorkflow.tag";
import { shouldPersistStableSignalId, parseSignalState } from "../utils";
import { clearExecutionCurrentIfSuspendedOnStep } from "../current";
import {
  commitDurableWaitCompletion,
  runBestEffortCleanup,
} from "../waiterCore";
import { durableExecutionInvariantError } from "../../../../errors";

/** Collaborators needed to deliver one signal record to one chain hop. */
export interface SignalHopDeps {
  store: IDurableStore;
  logger: Pick<Logger, "warn">;
  resolveTask: (
    workflowKey: string,
    version?: number,
  ) => ITask<any, Promise<any>, any, any, any, any> | undefined;
}

/**
 * What happened at one hop of the continuation chain:
 * - `not-waiting`: no live matching waiter could accept the signal
 * - `follow`: the hop continued; retry on its successor
 * - `delivered`: completed a waiter on this hop
 */
export type SignalHopOutcome =
  | { kind: "not-waiting" }
  | { kind: "follow"; nextExecutionId: string }
  | {
      kind: "delivered";
      stepId: string;
      wakeup: Timer;
      wakeupCommitted: boolean;
    };

const MAX_COMMIT_CONFLICTS = 10;

function inspectSignalWaiterState(params: {
  signalId: string;
  result: unknown;
}): { kind: "stale" } | { kind: "waiting"; timerId?: string } {
  const state = parseSignalState(params.result);
  if (!state) return { kind: "stale" };
  if (state.signalId !== undefined && state.signalId !== params.signalId) {
    return { kind: "stale" };
  }
  if (state.state !== "waiting") return { kind: "stale" };
  return { kind: "waiting", timerId: state.timerId };
}

async function warnBestEffort(
  deps: SignalHopDeps,
  message: string,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await deps.logger.warn(message, details);
  } catch {
    // Observability stays best-effort; the delivery outcome is the contract.
  }
}

async function clearSignalWaitCurrentBestEffort(
  deps: SignalHopDeps,
  params: { executionId: string; stepId: string; signalId: string },
): Promise<void> {
  try {
    await clearExecutionCurrentIfSuspendedOnStep(
      deps.store,
      params.executionId,
      { stepId: params.stepId, kinds: ["waitForSignal"] },
    );
  } catch (error) {
    await warnBestEffort(
      deps,
      "Durable waitForSignal current cleanup failed; resuming execution anyway.",
      { ...params, error },
    );
  }
}

async function commitDeliveredSignal(
  store: IDurableStore,
  params: {
    executionId: string;
    signalId: string;
    stepId: string;
    completedSignalState: Record<string, unknown>;
    signalRecord: DurableSignalRecord;
    timerId?: string;
  },
  wakeup: Timer,
): Promise<"with-wake" | "without-wake" | false> {
  const stepResult = {
    executionId: params.executionId,
    stepId: params.stepId,
    result: params.completedSignalState,
    completedAt: new Date(),
  };
  const delivery: SignalDeliveryCommit = {
    executionId: params.executionId,
    signalId: params.signalId,
    stepId: params.stepId,
    stepResult,
    signalRecord: params.signalRecord,
    timerId: params.timerId,
  };

  if (store.commitSignalDeliveryAndWake) {
    return (
      (await store.commitSignalDeliveryAndWake(delivery, wakeup)) && "with-wake"
    );
  }

  const committed = await commitDurableWaitCompletion({
    store,
    stepResult,
    timerId: params.timerId,
    commitAtomically: store.commitSignalDelivery
      ? () => store.commitSignalDelivery!(delivery)
      : undefined,
    onFallbackCommitted: async () => {
      await runBestEffortCleanup(() =>
        store.appendSignalRecord(
          params.executionId,
          params.signalId,
          params.signalRecord,
        ),
      );
      await runBestEffortCleanup(() =>
        store.deleteSignalWaiter(
          params.executionId,
          params.signalId,
          params.stepId,
        ),
      );
    },
  });
  return committed && "without-wake";
}

/** Completes the earliest live waiter, or returns null when none can accept. */
async function completeNextWaiter(
  deps: SignalHopDeps,
  executionId: string,
  signalId: string,
  record: DurableSignalRecord,
): Promise<Extract<SignalHopOutcome, { kind: "delivered" }> | null> {
  let commitConflictCount = 0;

  for (;;) {
    const waiter = await deps.store.peekNextSignalWaiter(executionId, signalId);
    if (!waiter) return null;

    const waitingStep = await deps.store.getStepResult(
      executionId,
      waiter.stepId,
    );
    const waiterState = waitingStep
      ? inspectSignalWaiterState({ signalId, result: waitingStep.result })
      : ({ kind: "stale" } as const);
    if (waiterState.kind === "stale") {
      await deps.store.deleteSignalWaiter(executionId, signalId, waiter.stepId);
      continue;
    }

    const completedSignalState = shouldPersistStableSignalId(
      waiter.stepId,
      signalId,
    )
      ? { state: "completed" as const, signalId, payload: record.payload }
      : { state: "completed" as const, payload: record.payload };
    const wakeup: Timer = {
      id: `signal_resume:${executionId}:${waiter.stepId}`,
      executionId,
      type: TimerType.Retry,
      fireAt: new Date(deps.store.getWorkflowTime?.() ?? Date.now()),
      status: TimerStatus.Pending,
    };
    const committed = await commitDeliveredSignal(
      deps.store,
      {
        executionId,
        signalId,
        stepId: waiter.stepId,
        completedSignalState,
        signalRecord: record,
        timerId: waiterState.timerId ?? waiter.timerId,
      },
      wakeup,
    );
    if (!committed) {
      const execution = await deps.store.getExecution(executionId);
      if (!execution || isExecutionTerminal(execution.status)) return null;

      commitConflictCount += 1;
      if (commitConflictCount >= MAX_COMMIT_CONFLICTS) {
        return durableExecutionInvariantError.throw({
          message: `Signal '${signalId}' delivery for execution '${executionId}' exceeded the atomic commit retry budget.`,
        });
      }
      continue;
    }
    await clearSignalWaitCurrentBestEffort(deps, {
      executionId,
      signalId,
      stepId: waiter.stepId,
    });
    return {
      kind: "delivered",
      stepId: waiter.stepId,
      wakeup,
      wakeupCommitted: committed === "with-wake",
    };
  }
}

/**
 * Delivers one signal record to one hop. Callers hold that hop's signal lock,
 * so the follow decision and the delivery are atomic against other signals.
 */
export async function deliverSignalToHop(
  deps: SignalHopDeps,
  params: {
    requestedExecutionId: string;
    hopExecutionId: string;
    signalId: string;
    record: DurableSignalRecord;
  },
): Promise<SignalHopOutcome> {
  const { hopExecutionId, signalId } = params;
  const execution = await deps.store.getExecution(hopExecutionId);
  const brokenChain = (reason: string) =>
    warnBestEffort(
      deps,
      "Durable signal dropped: continuation chain is broken.",
      {
        executionId: params.requestedExecutionId,
        tipExecutionId: hopExecutionId,
        reason,
      },
    );
  const continuedHop = async (
    nextExecutionId: string | undefined,
  ): Promise<SignalHopOutcome> => {
    if (nextExecutionId) return { kind: "follow", nextExecutionId };
    await brokenChain("continued_as_new without a successor link");
    return { kind: "not-waiting" };
  };
  if (!execution) {
    // A missing successor mid-chain means corrupt lineage worth surfacing.
    if (hopExecutionId !== params.requestedExecutionId) {
      await brokenChain("successor record is missing");
    }
    return { kind: "not-waiting" };
  }
  if (execution.status === ExecutionStatus.ContinuedAsNew) {
    return continuedHop(execution.continuedAsExecutionId);
  }
  if (isExecutionTerminal(execution.status)) return { kind: "not-waiting" };

  const task = deps.resolveTask(
    execution.workflowKey,
    execution.workflowVersion,
  );
  const declaredSignalIds = task
    ? getDeclaredDurableWorkflowSignalIds(task)
    : null;
  if (declaredSignalIds !== null && !declaredSignalIds.has(signalId)) {
    return durableExecutionInvariantError.throw({
      message: `Signal '${signalId}' is not declared in durableWorkflow.signals for workflow '${execution.workflowKey}'.`,
    });
  }

  const delivered = await completeNextWaiter(
    deps,
    hopExecutionId,
    signalId,
    params.record,
  );
  if (delivered) return delivered;

  // Continue-as-new commits independently of signal registration.
  const latest = await deps.store.getExecution(hopExecutionId);
  if (latest?.status === ExecutionStatus.ContinuedAsNew) {
    return continuedHop(latest.continuedAsExecutionId);
  }
  return { kind: "not-waiting" };
}
