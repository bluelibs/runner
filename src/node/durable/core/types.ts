import type { ExecutionRetention } from "./retention";
/**
 * Maximum buffered (unconsumed) signals per execution+signal key. Senders
 * past this point get an explicit backpressure error instead of growing
 * the backlog without bound.
 */
export const MAX_QUEUED_SIGNALS_PER_KEY = 10_000;

/**
 * Maximum retained signal history records per execution+signal key. Older
 * records past this point are trimmed (newest kept) as a bounded-retention
 * policy; delivery state is never trimmed.
 */
export const MAX_SIGNAL_HISTORY_PER_KEY = 1_000;

export const ExecutionStatus = {
  Pending: "pending",
  Running: "running",
  Cancelling: "cancelling",
  Retrying: "retrying",
  Sleeping: "sleeping",
  Paused: "paused",
  Completed: "completed",
  CompensationFailed: "compensation_failed",
  Failed: "failed",
  Cancelled: "cancelled",
  ContinuedAsNew: "continued_as_new",
} as const;

export type ExecutionStatus =
  (typeof ExecutionStatus)[keyof typeof ExecutionStatus];

/**
 * Whether an execution has reached a final state and will not transition again.
 * Used to short-circuit work (kickoff, cancellation, delivery failure) against
 * executions that are already done.
 */
export function isExecutionTerminal(status: ExecutionStatus): boolean {
  return (
    status === ExecutionStatus.Completed ||
    status === ExecutionStatus.Failed ||
    status === ExecutionStatus.CompensationFailed ||
    status === ExecutionStatus.Cancelled ||
    status === ExecutionStatus.ContinuedAsNew
  );
}

/**
 * Extra metadata for active durable step tracking.
 *
 * `childWorkflowKey` uses the durable persisted workflow identity so
 * dashboards and operator tooling see the same stable child workflow key that
 * durable uses.
 */
export interface DurableExecutionCurrentWorkflowMeta {
  childWorkflowKey: string;
}

/**
 * Canonical live view of a durable execution suspended in `sleep()`.
 */
export interface DurableExecutionCurrentSleep {
  kind: "sleep";
  stepId: string;
  /** Timestamp when this current state was persisted or last restored. */
  startedAt: Date;
  waitingFor: {
    type: "sleep";
    params: {
      durationMs?: number;
      fireAtMs: number;
      timerId: string;
    };
  };
}

/**
 * Canonical live view of a durable execution suspended in `waitForSignal()`.
 */
export interface DurableExecutionCurrentSignalWait {
  kind: "waitForSignal";
  stepId: string;
  /** Timestamp when this current state was persisted or last restored. */
  startedAt: Date;
  waitingFor: {
    type: "signal";
    params: {
      signalId: string;
      timeoutMs?: number;
      timeoutAtMs?: number;
      timerId?: string;
    };
  };
}

/**
 * Canonical live view of a durable execution suspended in `waitForExecution()`.
 */
export interface DurableExecutionCurrentExecutionWait {
  kind: "waitForExecution";
  stepId: string;
  /** Timestamp when this current state was persisted or last restored. */
  startedAt: Date;
  waitingFor: {
    type: "execution";
    params: {
      targetExecutionId: string;
      targetWorkflowKey: string;
      timeoutMs?: number;
      timeoutAtMs?: number;
      timerId?: string;
    };
  };
}

/**
 * Best-effort live view of a durable execution actively running user code
 * inside a durable step.
 */
export interface DurableExecutionCurrentStep {
  kind: "step";
  stepId: string;
  /** Timestamp when this active position was recorded. */
  startedAt: Date;
  meta?: DurableExecutionCurrentWorkflowMeta;
}

/**
 * Best-effort live view of a durable execution evaluating a durable switch.
 */
export interface DurableExecutionCurrentSwitch {
  kind: "switch";
  stepId: string;
  /** Timestamp when this active position was recorded. */
  startedAt: Date;
}

/**
 * Live execution position for operator tooling and status reads.
 *
 * Waiting states are durable truth because they are derived from persisted wait
 * state. Active states are best-effort because abrupt process loss can leave a
 * stale in-flight position until the next durable transition overwrites it.
 */
export type DurableExecutionCurrent =
  | DurableExecutionCurrentSleep
  | DurableExecutionCurrentSignalWait
  | DurableExecutionCurrentExecutionWait
  | DurableExecutionCurrentStep
  | DurableExecutionCurrentSwitch;

export interface Execution<TInput = unknown, TResult = unknown> {
  /**
   * Scheduling priority. Higher integers are claimed before lower integers;
   * omitted and legacy records use the default `0`.
   */
  priority?: number;
  /** Implementation version pinned at admission; absent for legacy workflows. */
  workflowVersion?: number;
  /** Ordered operation capture is available from the beginning of this run. */
  historyRecorded?: boolean;
  /** Source of an explicit checkpoint branch. */
  resetFromExecutionId?: string;
  /** First operation omitted from the retained checkpoint prefix. */
  resetBeforeStep?: string;
  /** Operator explanation for a checkpoint branch. */
  resetReason?: string;
  id: string;
  workflowKey: string;
  /** Optional parent execution when this workflow was started by another durable workflow. */
  parentExecutionId?: string;
  /** @internal The parent was present in this backend when this child was admitted. */
  parentExecutionInStore?: true;
  input: TInput | undefined;
  status: ExecutionStatus;
  result?: TResult;
  error?: {
    message: string;
    stack?: string;
    /** Durable step or switch position active when the attempt failed. */
    stepId?: string;
  };
  /** Optional cancellation metadata (cooperative cancellation). */
  cancelledAt?: Date;
  cancelRequestedAt?: Date;
  /** Timestamp when the execution entered `paused` status, if ever. */
  pausedAt?: Date;
  /**
   * Non-terminal status the execution held when it was paused. Resume
   * restores this status and re-kicks, letting replay sort out timers and
   * signals. Cleared on resume.
   */
  pausedFrom?: ExecutionStatus;
  /**
   * Source execution id when this execution was created via restart.
   * Always set on restart-created executions.
   */
  restartedFromExecutionId?: string;
  /**
   * Best-effort forward link to the execution created by restarting this one.
   * Last-writer-wins when restarted more than once.
   */
  restartedAsExecutionId?: string;
  /**
   * Marks input that crossed runtimes without schema validation (a restart
   * override issued where the task is unknown, or a continue-as-new
   * payload). The first worker that runs this execution validates the input
   * and either fails fast or clears the flag.
   */
  inputNeedsValidation?: boolean;
  /**
   * Continue-as-new hops from the lineage root. Roots and pre-bound
   * executions carry no value (treated as zero); each successor stores its
   * own depth so the bound needs no chain walk.
   */
  continuationDepth?: number;
  /** Source execution id when this execution was created via continue-as-new. */
  continuedFromExecutionId?: string;
  /**
   * Forward link to the live successor when this execution closed as
   * `continued_as_new`. Waiters and signals follow this chain to the tip.
   */
  continuedAsExecutionId?: string;
  attempt: number;
  maxAttempts: number;
  timeout?: number;
  /**
   * Optional live execution position for operator tooling and status pages.
   *
   * Waiting states are canonical durable truth. Active states are best-effort.
   */
  current?: DurableExecutionCurrent;
  createdAt: Date;
  updatedAt: Date;
  /** Admission-time successful history retention policy. */
  retention?: ExecutionRetention;
  /** History has been collected; the completion receipt and result remain readable. */
  historyCollectedAt?: Date;
  completedAt?: Date;
}

export interface StepResult<T = unknown> {
  executionId: string;
  stepId: string;
  result: T;
  completedAt: Date;
}

/**
 * Workflow-owned typed state record for one durable execution.
 *
 * There is at most one record per execution id. Every write is a memoized
 * step, so replay skips writes that were already applied and never rolls the
 * record back to an earlier value. The record is carried across
 * continue-as-new and never carried on restart.
 * Deliberately not named `ExecutionState`, which is taken by the dashboard
 * projection (`DurableExecutionState`).
 */
export interface WorkflowState<TState = unknown> {
  /** Execution that owns this state record. */
  executionId: string;
  /** Workflow-owned typed value. */
  state: TState;
  /** Time of the last write. */
  updatedAt: Date;
}

/**
 * Dashboard-safe summary of a durable execution.
 *
 * This is the read path dashboards and status pages should use. It carries
 * the active position (`current`), progress counters, and timings — but
 * deliberately excludes `input`, `result`, and `error`, which may contain
 * sensitive payloads. Use `DurableOperator.getExecutionDetail()` only for
 * break-glass recovery, never for routine display.
 */
export interface DurableExecutionState {
  /** Scheduling priority; absent legacy records use the default `0`. */
  priority?: number;
  /** Pinned implementation version; absent for legacy workflows. */
  workflowVersion?: number;
  id: string;
  workflowKey: string;
  /** Optional parent execution when this workflow was started by another durable workflow. */
  parentExecutionId?: string;
  status: ExecutionStatus;
  attempt: number;
  maxAttempts: number;
  /**
   * Optional live execution position for operator tooling and status pages.
   *
   * Waiting states are canonical durable truth. Active states are best-effort.
   */
  current?: DurableExecutionCurrent;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
}

/**
 * Persisted delivery record for a durable signal.
 */
export interface DurableSignalRecord<TPayload = unknown> {
  /**
   * Unique signal-record identifier for dedupe/history purposes.
   */
  id: string;
  payload: TPayload;
  receivedAt: Date;
}

/**
 * Queued durable signal payload stored before a waiter consumes it.
 */
export interface DurableQueuedSignalRecord<
  TPayload = unknown,
> extends DurableSignalRecord<TPayload> {}

/**
 * Persisted signal journal state for one execution + signal id pair.
 */
export interface DurableSignalState<TPayload = unknown> {
  executionId: string;
  signalId: string;
  queued: Array<DurableQueuedSignalRecord<TPayload>>;
  history: Array<DurableSignalRecord<TPayload>>;
}

/**
 * Indexed durable signal waiter metadata used to resume the earliest waiter.
 */
export interface DurableSignalWaiter {
  executionId: string;
  signalId: string;
  stepId: string;
  /**
   * Deterministic ordering key for waiter selection.
   */
  sortKey: string;
  /**
   * Optional timeout timer id associated with this waiter.
   */
  timerId?: string;
}

/**
 * Indexed durable execution waiter metadata used to resume parent workflows
 * once another execution reaches a terminal state.
 */
export interface DurableExecutionWaiter {
  /**
   * Parent execution currently suspended in `waitForExecution()`.
   */
  executionId: string;
  /**
   * Target execution being awaited.
   */
  targetExecutionId: string;
  /**
   * Durable wait step persisted in the parent execution.
   */
  stepId: string;
  /**
   * Optional timeout timer id associated with this waiter.
   */
  timerId?: string;
}

export const TimerType = {
  Sleep: "sleep",
  Timeout: "timeout",
  Scheduled: "scheduled",
  Cron: "cron",
  Retry: "retry",
  SignalTimeout: "signal_timeout",
} as const;

export type TimerType = (typeof TimerType)[keyof typeof TimerType];

export const TimerStatus = {
  Pending: "pending",
  Fired: "fired",
} as const;

export type TimerStatus = (typeof TimerStatus)[keyof typeof TimerStatus];

export interface Timer {
  /**
   * Scheduling priority inherited from the owning execution or schedule.
   * Higher integers are claimed before lower integers; omitted uses `0`.
   */
  priority?: number;
  /** Internal retry redrive retained until the command FIFO is empty. */
  commandWakeup?: true;
  /** Backoff level carried when a saturated workflow admission retry is dispatched. */
  workflowAdmissionRetry?: number;
  /** Pinned scheduled workflow version, when declared. */
  workflowVersion?: number;
  id: string;
  executionId?: string;
  stepId?: string;
  scheduleId?: string;
  workflowKey?: string;
  input?: unknown;
  type: TimerType;
  fireAt: Date;
  status: TimerStatus;
}

export const ScheduleType = {
  Cron: "cron",
  Interval: "interval",
} as const;

export type ScheduleType = (typeof ScheduleType)[keyof typeof ScheduleType];

export const ScheduleStatus = {
  Active: "active",
  Paused: "paused",
} as const;

export type ScheduleStatus =
  (typeof ScheduleStatus)[keyof typeof ScheduleStatus];

export interface Schedule<TInput = unknown> {
  /** Scheduling priority inherited by executions started from this schedule. */
  priority?: number;
  /** Implementation version selected when this schedule was created. */
  workflowVersion?: number;
  /** Deployment owner when created through schedule reconciliation. */
  owner?: string;
  /** Managed timer identity used to fence obsolete deliveries after a change. */
  timerId?: string;
  id: string;
  workflowKey: string;
  type: ScheduleType;
  pattern: string;
  timezone?: string;
  input: TInput | undefined;
  status: ScheduleStatus;
  lastRun?: Date;
  nextRun?: Date;
  createdAt: Date;
  updatedAt: Date;
}
