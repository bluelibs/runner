import type { AnyTask } from "../../../../types/task";
import type {
  ExtractTaskInput,
  ResolveTaskOutput,
} from "../../../../types/utilities";
import type { DurableCommandOptions } from "./commands";
import type { ExecutionRetention } from "../retention";
import type { IEventDefinition } from "../../../../types/event";
import type { ITask } from "../../../../types/task";
import type { IDurableStore } from "./store";
import type { IDurableQueue } from "./queue";
import type { IEventBus } from "./bus";
import type { IDurableContext } from "./context";
import type { ExecutionStatus, Schedule } from "../types";
import type { DurableAuditEmitter } from "../audit";
import type { Logger } from "../../../../models/Logger";
import type { DurableTimerConfig } from "./timers";
import type {
  ReconcileSchedulesOptions,
  ReconcileSchedulesResult,
  ScheduleReconciliationConfig,
} from "./scheduleReconciliation";

export type { DurableTimerConfig } from "./timers";
export type {
  ReconcileSchedulesOptions,
  ReconcileSchedulesResult,
  ScheduleMissingWorkflow,
  ScheduleReconciliationConfig,
  ScheduledWorkflowIdentity,
} from "./scheduleReconciliation";

/** Custom executors receive inputs parsed by the task's declared input schema. */
export interface ITaskExecutor {
  /** Declare that `run()` applies the task input schema itself, as Runner's task pipeline does. */
  readonly validatesTaskInput?: true;

  run<TInput, TResult>(
    task: ITask<TInput, Promise<TResult>, any, any, any, any>,
    input?: TInput,
    options?: {
      /** Cooperative cancellation for the invocation. */
      signal: AbortSignal;
      /** Ordinary task invocation; omission retains the workflow result contract. */
      kind?: "step" | "command";
    },
  ): Promise<TResult>;
}

export interface CronScheduleOptions {
  id?: string;
  cron: string;
  timezone?: string;
  /** Higher integers are prioritized; defaults to `0`. */
  priority?: number;
  at?: never;
  delay?: never;
  interval?: never;
}

export interface IntervalScheduleOptions {
  id?: string;
  interval: number;
  /** Higher integers are prioritized; defaults to `0`. */
  priority?: number;
  at?: never;
  delay?: never;
  cron?: never;
  timezone?: never;
}

export interface OneTimeScheduleOptions {
  id?: string;
  at?: Date;
  delay?: number;
  /** Higher integers are prioritized; defaults to `0`. */
  priority?: number;
  cron?: never;
  interval?: never;
  timezone?: never;
}

export type RecurringScheduleConfig<TInput = unknown> =
  | {
      id: string;
      task: ITask<TInput, Promise<any>, any, any, any, any> | string;
      cron: string;
      timezone?: string;
      /** Higher integers are prioritized; defaults to `0`. */
      priority?: number;
      interval?: never;
      input: TInput;
    }
  | {
      id: string;
      task: ITask<TInput, Promise<any>, any, any, any, any> | string;
      interval: number;
      /** Higher integers are prioritized; defaults to `0`. */
      priority?: number;
      cron?: never;
      input: TInput;
    };

export type ScheduleConfig<TInput = unknown> = RecurringScheduleConfig<TInput>;

export type ScheduleOptions =
  | OneTimeScheduleOptions
  | CronScheduleOptions
  | IntervalScheduleOptions;

export type EnsureScheduleOptions =
  | CronScheduleOptions
  | IntervalScheduleOptions;

export type UpdateScheduleOptions =
  | {
      input?: unknown;
      priority?: number;
      cron?: never;
      interval?: never;
      timezone?: never;
    }
  | {
      cron: string;
      timezone?: string;
      priority?: number;
      interval?: never;
      input?: unknown;
    }
  | {
      interval: number;
      cron?: never;
      timezone?: never;
      priority?: number;
      input?: unknown;
    };

export interface DurableServiceConfig {
  /** Default successful execution history retention. */
  retention?: ExecutionRetention;
  /** Background history collection; defaults to enabled, every 60 seconds, 100 records. */
  garbageCollection?: {
    /** Enables background collection. Defaults to true. */
    enabled?: boolean;
    /** Interval between collection passes in milliseconds. Defaults to 60000. */
    intervalMs?: number;
    /** Maximum executions collected per pass. Defaults to 100. */
    batchSize?: number;
  };
  store: IDurableStore;
  queue?: IDurableQueue;
  eventBus?: IEventBus;
  /** Store polling for callers waiting on executions or command receipts. */
  wait?: {
    /** Fallback poll delay from 1 to 2147483647 ms. Defaults to 500, or 5000 with PostgreSQL notifications. */
    defaultPollIntervalMs?: number;
  };
  logger?: Logger;
  taskExecutor?: ITaskExecutor;
  determinism?: {
    /**
     * Internal step IDs for `sleep()`, `waitForSignal()`, and bridged event emissions default to call-order based IDs.
     * In production this can be a replay/versioning footgun when refactors change call order.
     *
     * - "allow" (default): do nothing
     * - "warn": emit a warning on first implicit internal step per kind
     * - "error": throw when an implicit internal step id would be used
     */
    implicitInternalStepIds?: "allow" | "warn" | "error";
  };
  /**
   * Unique identifier for this worker instance.
   * Used for distributed timer coordination to ensure only one worker processes each timer.
   * If not provided, a random UUID is generated.
   */
  workerId?: string;
  /**
   * Runs a callback with the given durable context available.
   * In Runner environments this is typically implemented via AsyncLocalStorage
   * so tasks can call `durable.use()`.
   */
  contextProvider?: <R>(
    context: IDurableContext,
    fn: () => Promise<R> | R,
  ) => Promise<R> | R;
  /**
   * Resolves tasks by id for resuming/recovering executions.
   * Useful in Runner environments where tasks are registered in the Store registry.
   */
  taskResolver?: (
    workflowKey: string,
    version?: number,
  ) => ITask<any, Promise<any>, any, any, any, any> | undefined;
  /**
   * Resolves the durable persisted workflow key for a task definition.
   * In Runner environments this prefers tags.durableWorkflow.with({ key })
   * and falls back to the canonical runtime task id.
   */
  workflowKeyResolver?: (
    task: ITask<any, Promise<any>, any, any, any, any>,
  ) => string | undefined;
  /** Canonical Runner task addressing for command and task-step identities. */
  taskKeyResolver?: (task: AnyTask) => string;
  audit?: {
    enabled?: boolean;
    emitter?: DurableAuditEmitter;
  };
  /**
   * Processes persisted sleeps, delayed retries, wait timeouts, and scheduled
   * starts on this process. Enabled by default; disable on API processes when
   * workers sharing the store handle timers. Queue consumption and orphan
   * recovery are configured independently; execution heartbeats are automatic.
   *
   * When both `timers` and deprecated `polling` are supplied, each defined
   * `timers` field wins; omitted fields fall back to `polling`, then defaults.
   */
  timers?: DurableTimerConfig;
  /**
   * Legacy timer-processing configuration. Defaults and behavior are preserved.
   * Each field is used only when its corresponding `timers` field is omitted.
   * @deprecated Use `timers`; replace `polling.interval` with `timers.pollIntervalMs`.
   */
  polling?: Omit<DurableTimerConfig, "pollIntervalMs"> & {
    /**
     * Delay between checks for due timers, in milliseconds. Default: 1000.
     * @deprecated Use `timers.pollIntervalMs`.
     */
    interval?: number;
  };
  recovery?: {
    /** Continuously sweep for orphaned executions. Opt-in; requires atomic ownership and indexed store capabilities. */
    enabled?: boolean;
    /** Continuous sweep interval in milliseconds. Default: 5000. */
    intervalMs?: number;
    /** Maximum metadata candidates inspected per continuous sweep (1–1000). Default: 100. */
    batchSize?: number;
    /** Automatically starts background orphan recovery when the runtime boots. */
    onStartup?: boolean;
    /** Maximum number of concurrent recovery attempts per drain. Default: 10. */
    concurrency?: number;
    /** Time-to-live for per-execution recovery claims in milliseconds. Default: 30000. */
    claimTtlMs?: number;
  };
  execution?: {
    maxAttempts?: number;
    timeout?: number;
    /**
     * When a queue is configured, `start()` persists the execution and then enqueues it.
     * If enqueue fails (eg. broker outage), the execution would otherwise remain "pending" forever.
     *
     * This delay arms a small store-backed timer as a failsafe so workers can retry resuming it
     * via the poller. Default: 10000 (10s). Set to 0 to disable.
     */
    kickoffFailsafeDelayMs?: number;
    /**
     * Maximum continue-as-new hops per lineage. Traversals walk the chain
     * hop by hop, so this bounds both runaway growth and worst-case
     * traversal cost. Must be a non-negative integer (validated at
     * construction). Default: 1000. Zero disables continuations (the
     * over-limit run fails with a clear rejection instead).
     */
    maxContinuationDepth?: number;
  };
  /** Desired recurring schedules reconciled at startup. Use an empty list to retire the owner's last schedules. */
  schedules?: readonly ScheduleConfig<any>[];
  /** Ownership, pruning, and fleet validation for the startup schedule list. */
  scheduleReconciliation?: ScheduleReconciliationConfig;
  tasks?: Array<ITask<any, Promise<any>, any, any, any, any>>;
}

export interface ExecuteOptions {
  /** Overrides successful execution history retention. */
  retention?: ExecutionRetention;
  timeout?: number;
  /**
   * Scheduling priority. Higher integers are claimed before lower integers;
   * defaults to `0`. Must be a safe integer.
   */
  priority?: number;
  /**
   * Optional parent execution linkage for nested durable workflow starts.
   * Useful for operator tooling and execution tree visualizations.
   */
  parentExecutionId?: string;
  /**
   * Optional workflow-level idempotency key.
   * When supported by the store, repeated callers using the same key receive the
   * same executionId and keep the originally stored input.
   *
   * Existing executions are only re-admitted automatically when they are still
   * pending kickoff or already retrying. Running or sleeping workflows are not
   * implicitly resumed by repeating the same idempotent start.
   */
  idempotencyKey?: string;
}

export interface WaitOptions {
  timeout?: number;
  /** Overrides the fallback poll delay. Accepts values from 1 to 2147483647 ms. */
  waitPollIntervalMs?: number;
}

/**
 * Options for restarting a terminal or paused execution.
 */
export interface RestartExecutionOptions {
  /**
   * Optional fresh idempotency key for the restart call itself, so repeated
   * restart calls with the same key dedupe to one new execution. Keys are
   * scoped by workflow, not by source: reusing one key across different
   * sources is rejected as a conflict instead of cross-linking lineages.
   */
  idempotencyKey?: string;
  /**
   * Optional input override for the restarted run. When omitted, the source
   * execution input is reused. Pass `{ input: undefined }` to explicitly
   * restart without input. Workflow state is never carried: restart
   * always starts from input; use continue-as-new to carry state. Overrides
   * issued where the task is unknown are validated by the first worker that
   * runs the restarted execution instead.
   */
  input?: unknown;
}

export interface StartAndWaitOptions extends ExecuteOptions {
  /**
   * Optional caller wait timeout for `startAndWait()`.
   * Separate from `ExecuteOptions.timeout`, which bounds workflow runtime.
   * Use this when the caller should stop waiting even if the workflow keeps running.
   */
  waitTimeout?: number;
  /** Overrides the fallback poll delay. Accepts values from 1 to 2147483647 ms. */
  waitPollIntervalMs?: number;
}

export interface DurableStartAndWaitResult<TResult = unknown> {
  durable: {
    executionId: string;
  };
  data: TResult;
}

export interface RecoverRecoveredReportType {
  executionId: string;
  status: ExecutionStatus;
}

export type RecoverSkippedReasonType =
  | "pending_timer"
  | "claimed_elsewhere"
  | "not_recoverable";

export interface RecoverSkippedReportType {
  executionId: string;
  status: ExecutionStatus;
  reason: RecoverSkippedReasonType;
}

export interface RecoverFailureReportType {
  executionId: string;
  status: ExecutionStatus;
  errorMessage: string;
}

/**
 * Summary returned by `recover()` so callers can decide whether startup should
 * continue, warn, or fail based on partial recovery outcomes.
 */
export interface RecoverReportType {
  scannedCount: number;
  recoveredCount: number;
  skippedCount: number;
  failedCount: number;
  recovered: RecoverRecoveredReportType[];
  skipped: RecoverSkippedReportType[];
  failures: RecoverFailureReportType[];
}

export interface IDurableService {
  /** @internal Dispatches persisted work through the configured queue or embedded worker. */
  kickoffExecution?(executionId: string): Promise<void>;

  /** Runs a declared command. Optional for compatibility with custom service adapters. */
  command?<TTask extends AnyTask>(
    executionId: string,
    task: TTask,
    input: ExtractTaskInput<TTask>,
    options?: DurableCommandOptions,
  ): Promise<ResolveTaskOutput<TTask>>;

  /**
   * Stops worker, polling, recovery, and other background durable ownership for
   * this runtime instance, closes new background durable admissions, and
   * rejects new top-level durable starts while still letting already-admitted
   * executions settle during shutdown drain.
   */
  cooldown(): Promise<void>;

  /**
   * Cooperatively interrupts only the live in-process durable attempts owned by
   * this runtime instance.
   *
   * Runner uses this during the shutdown abort window so active durable steps
   * can stop promptly without being marked failed or cancelled.
   */
  interruptActiveAttempts(reason?: string): void;

  /**
   * Starts a workflow execution.
   * Task-level admission stays owned by Runner, but durable rejects new
   * starts once this runtime has begun cooldown.
   */
  start<TInput, TResult>(
    task: ITask<TInput, Promise<TResult>, any, any, any, any>,
    input?: TInput,
    options?: ExecuteOptions,
  ): Promise<string>;
  start(
    task: string,
    input?: unknown,
    options?: ExecuteOptions,
  ): Promise<string>;

  /**
   * Request cancellation for an execution.
   * Cancellation is cooperative and cannot preempt arbitrary in-process async work.
   * Running executions first move into a non-terminal cancellation-requested state
   * so the active step can observe its AbortSignal; live propagation uses the
   * durable event bus when configured, with polling fallback for runtimes that
   * do not provide one. Waiters unblock once the attempt exits and the execution
   * becomes terminal `cancelled`. A `continued_as_new` id cancels its live
   * chain tip.
   */
  cancelExecution(executionId: string, reason?: string): Promise<void>;

  /**
   * Pauses a non-terminal execution so it stops advancing until resumed.
   * Timers keep their `fireAt` and signals may settle persisted wait state;
   * resume re-kicks the execution to let replay sort it out.
   * Rejected for terminal and `cancelling` executions. A `continued_as_new`
   * id pauses its live chain tip.
   */
  pauseExecution(executionId: string): Promise<void>;

  /**
   * Resumes a paused execution from its pause point with no lost signals.
   * Rejected for executions that are not paused or whose continuation
   * ancestor has already been restarted. A `continued_as_new` id resumes
   * its chain tip.
   */
  resumeExecution(executionId: string): Promise<void>;

  /**
   * Restarts a terminal or paused execution as a fresh run and returns the
   * new execution id. Restart re-runs from (optionally overridden) input
   * with fresh steps and no carried state. Rejected for active executions:
   * pause or cancel them first. A `continued_as_new` execution re-runs from
   * its own input and is rejected while its chain tip is still active. A
   * repeated idempotency key returns the restart it already produced.
   */
  restartExecution(
    executionId: string,
    options?: RestartExecutionOptions,
  ): Promise<string>;

  /**
   * Reads the live workflow-owned typed state for an execution.
   * Resolves `undefined` until the workflow first sets state; throws when the
   * execution does not exist.
   */
  getState<T>(executionId: string): Promise<T | undefined>;

  wait<TResult>(executionId: string, options?: WaitOptions): Promise<TResult>;

  /**
   * Starts a workflow and waits for completion.
   * Task-level admission stays owned by Runner, but durable rejects new
   * starts once this runtime has begun cooldown.
   * Returns the started execution id together with the workflow result payload.
   */
  startAndWait<TInput, TResult>(
    task: ITask<TInput, Promise<TResult>, any, any, any, any>,
    input?: TInput,
    options?: StartAndWaitOptions,
  ): Promise<DurableStartAndWaitResult<TResult>>;
  startAndWait<TResult = unknown>(
    task: string,
    input?: unknown,
    options?: StartAndWaitOptions,
  ): Promise<DurableStartAndWaitResult<TResult>>;

  schedule<TInput, TResult>(
    task: ITask<TInput, Promise<TResult>, any, any, any, any>,
    input: TInput | undefined,
    options: ScheduleOptions,
  ): Promise<string>;
  schedule(
    task: string,
    input: unknown,
    options: ScheduleOptions,
  ): Promise<string>;

  /**
   * Idempotently create (or update) a recurring schedule (cron/interval) with a stable id.
   * Safe to call concurrently from multiple processes.
   */
  ensureSchedule<TInput, TResult>(
    task: ITask<TInput, Promise<TResult>, any, any, any, any>,
    input: TInput | undefined,
    options: EnsureScheduleOptions & { id: string },
  ): Promise<string>;
  ensureSchedule(
    task: string,
    input: unknown,
    options: EnsureScheduleOptions & { id: string },
  ): Promise<string>;

  /** Previews or applies a deployment's complete list of managed recurring schedules. */
  reconcileSchedules?(
    options: ReconcileSchedulesOptions,
  ): Promise<ReconcileSchedulesResult>;

  /**
   * Recover incomplete executions and report which ones were resumed, skipped,
   * or failed during recovery.
   */
  recover(): Promise<RecoverReportType>;

  /**
   * Starts persisted timer processing for sleeps, retries, wait timeouts, and
   * scheduled starts, even when automatic startup is disabled with `timers.enabled`.
   */
  start(): void;

  stop(): Promise<void>;

  pauseSchedule(scheduleId: string): Promise<void>;
  resumeSchedule(scheduleId: string): Promise<void>;
  getSchedule(scheduleId: string): Promise<Schedule | null>;
  listSchedules(): Promise<Schedule[]>;
  updateSchedule(
    scheduleId: string,
    updates: UpdateScheduleOptions,
  ): Promise<void>;
  removeSchedule(scheduleId: string): Promise<void>;

  /**
   * Deliver a payload to an already registered `waitForSignal()` waiter.
   * Follows continuation links. Throws `durableSignalNotWaitingError` when
   * the signal cannot be delivered to a waiter, without buffering the payload.
   */
  signal<TPayload>(
    executionId: string,
    signal: IEventDefinition<TPayload>,
    payload: TPayload,
  ): Promise<void>;
}

/** A delivery that could not complete under an execution lease stays pending. */
export type ExecutionDispatchResult = void | "lease-unavailable";

/** Dispatch options for a queue or timer delivery. */
export interface ExecutionDispatchOptions {
  /** Wait for the current lease before attempting to process this delivery. */
  waitForLease: boolean;
  /** Leave a future persisted workflow retry to its timer for an advisory dispatch. */
  respectRetryBackoff?: true;
  /** Bounded backoff level for a numeric workflow admission retry. */
  workflowAdmissionRetry?: number;
  /** Report lease contention without waiting so an existing wake-up stays pending. */
  reportLeaseUnavailable?: true;
}

export interface IDurableExecutionProcessor {
  /** Runs an execution attempt if its lease is available. */
  processExecution(executionId: string): Promise<void>;
  /** Reports a lost lease, and waits for the previous execution lease on redelivery. */
  processExecution(
    executionId: string,
    options: ExecutionDispatchOptions | undefined,
  ): Promise<ExecutionDispatchResult>;

  /**
   * Marks an execution as terminally failed when queue delivery attempts are
   * exhausted and the message is being dropped.
   */
  failExecutionDeliveryExhausted(
    executionId: string,
    details: {
      messageId: string;
      attempts: number;
      maxAttempts: number;
      errorMessage: string;
    },
  ): Promise<void>;
}
