import type { IDurableStore } from "../interfaces/store";
import {
  ExecutionStatus,
  TimerStatus,
  TimerType,
  type Execution,
} from "../types";
import { getCancellationState } from "./ExecutionManager.cancellation";

/** Identifies the timer created when the given attempt fails. */
export function executionRetryTimerId(
  executionId: string,
  attempt: number,
): string {
  return `retry:${executionId}:${attempt}`;
}

/** Scope workflow and step admission timers to their owning execution. */
export function admissionRetryTimerPrefix(
  scope: "workflow" | "step",
  executionId: string,
): string {
  return `${scope}-admission:${executionId}:`;
}

/** Checks a queued wake-up against pending business and workflow admission deadlines. */
export async function isExecutionRetryDelayed(
  store: IDurableStore,
  execution: Execution,
): Promise<boolean> {
  if (!store.getExecutionTimers || getCancellationState(execution)) {
    return false;
  }

  const businessRetryId =
    execution.status === ExecutionStatus.Retrying
      ? executionRetryTimerId(execution.id, execution.attempt - 1)
      : undefined;
  const workflowAdmissionPrefix = admissionRetryTimerPrefix(
    "workflow",
    execution.id,
  );
  const timers = await store.getExecutionTimers(execution.id);
  const now = Date.now();
  return timers.some(
    (timer) =>
      timer.type === TimerType.Retry &&
      timer.status === TimerStatus.Pending &&
      timer.fireAt.getTime() > now &&
      (timer.id === businessRetryId ||
        timer.id.startsWith(workflowAdmissionPrefix)),
  );
}
