import type {
  Execution,
  DurableExecutionState,
  ExecutionStatus,
  DurableSignalRecord,
  DurableQueuedSignalRecord,
  DurableSignalState,
  DurableSignalWaiter,
  DurableExecutionWaiter,
  StepResult,
  Timer,
  Schedule,
  WorkflowState,
} from "../types";
import type { DurableAuditEntry } from "../audit";
import type { DurableExecutionOwnership } from "./ownership";
import type {
  DurableHistoryEntry,
  DurableHistoryUpdate,
  DurableCheckpointBranch,
} from "./history";
import type { DurableCommandRecord } from "./commands";

export type { DurableExecutionOwnership } from "./ownership";

export interface ListExecutionsOptions {
  /** Lifecycle states to include. Omit to include every state. */
  status?: ExecutionStatus[];
  /** Durable workflow key to include. */
  workflowKey?: string;
  /** Return only executions started directly by this parent execution. */
  parentExecutionId?: string;
  /** Maximum rows to return. Defaults to 100. */
  limit?: number;
  /** Number of matching rows to skip. Defaults to 0. */
  offset?: number;
  /**
   * Opaque keyset cursor for stable large-scale pagination.
   *
   * Rows are ordered by `createdAt` descending with `id` ascending as the
   * tiebreak. When present, only rows strictly after the cursor are
   * returned and `offset` is ignored, so later pages stay stable while new
   * executions are created concurrently. Prefer this over `offset` for
   * dashboards that page beyond the first few screens.
   */
  cursor?: string;
}

/**
 * Non-empty list of allowed source statuses for compare-and-set execution updates.
 */
export type ExpectedExecutionStatuses = readonly [
  ExecutionStatus,
  ...ExecutionStatus[],
];

/**
 * Durable schedule updates may change cadence or payload, but never storage identity.
 */
export type ScheduleUpdate = Omit<Partial<Schedule>, "id">;

/** Records needed to complete one persisted signal waiter. */
export interface SignalDeliveryCommit {
  /** Execution receiving the signal. */
  executionId: string;
  /** Signal ID on the waiter. */
  signalId: string;
  /** Step ID on the waiter. */
  stepId: string;
  /** Completed step checkpoint, including the delivered payload. */
  stepResult: StepResult;
  /** Delivery record to append to signal history. */
  signalRecord: DurableSignalRecord;
  /** Existing signal timeout to remove when the waiter completes. */
  timerId?: string;
}

export interface IDurableStore {
  /** True when multiple worker processes can share this store backend (e.g. PostgreSQL or Redis). */
  readonly isSharedAcrossProcesses?: boolean;

  /** Atomically creates a branch and its completed prefix if the source snapshot still matches. */
  createCheckpointExecution?(branch: DurableCheckpointBranch): Promise<boolean>;

  /** Logical workflow-timer clock for isolated test adapters; leases always use backend real time. */
  getWorkflowTime?(): number;

  /** Atomically inserts one command, FIFO membership, and one shared command wakeup; duplicates retain their receipt. */
  enqueueCommand?(command: DurableCommandRecord): Promise<DurableCommandRecord>;
  /** Atomically reschedules the shared wakeup while the FIFO is nonempty, otherwise removes it. Returns whether commands remain; never releases a timer claim. */
  rescheduleCommandTimer?(executionId: string, fireAt: Date): Promise<boolean>;
  /** Reads a command receipt, including after workflow history collection. */
  getCommand?(commandId: string): Promise<DurableCommandRecord | null>;
  /** Reads the next pending request without removing it. */
  getNextCommand?(executionId: string): Promise<DurableCommandRecord | null>;
  /** Updates only a live FIFO head; terminal receipts cannot be overwritten. */
  saveCommand?(command: DurableCommandRecord): Promise<boolean>;
  /** Atomically commits a receipt, optional staged state, FIFO removal, and removal of the final command wakeup. A target snapshot guards successful state application. */
  completeCommand?(
    command: DurableCommandRecord,
    expectedExecution?: Execution,
  ): Promise<boolean>;
  /** Optional ordered history capability; legacy custom stores need not implement it. */
  recordExecutionHistory?(
    executionId: string,
    operation: DurableHistoryUpdate,
  ): Promise<void>;
  /** Reads operation metadata without executing workflow code. */
  listExecutionHistory?(executionId: string): Promise<DurableHistoryEntry[]>;
  /**
   * Returns a call-scoped store that atomically verifies the execution lease
   * with each mutation. Loss invokes ownership.onLost before exposing an error.
   * Transient locks retain their own token checks so stale attempts can clean up.
   * Required for continuous cluster recovery; legacy custom stores may omit it.
   */
  withExecutionOwnership?(ownership: DurableExecutionOwnership): IDurableStore;
  /** Reads whether an execution lease is currently live, using backend expiry. */
  hasExecutionLease?(executionId: string): Promise<boolean>;
  /** Reads this execution's pending timers without scanning unrelated executions. */
  getExecutionTimers?(executionId: string): Promise<Timer[]>;
  /** Atomically collects due successful history, retaining completion receipts for replay and waiters. */
  collectCompletedHistory?(now: Date, limit: number): Promise<number>;
  /** Expire due completion receipts and dependent execution records, returning the number removed. */
  collectExpiredReceipts?(now: Date, limit: number): Promise<number>;
  saveExecution(execution: Execution): Promise<void>;
  /**
   * Atomically replaces an execution when its current status still matches one
   * of the expected statuses.
   */
  saveExecutionIfStatus(
    execution: Execution,
    expectedStatuses: ExpectedExecutionStatuses,
  ): Promise<boolean>;
  getExecution(id: string): Promise<Execution | null>;
  updateExecution(id: string, updates: Partial<Execution>): Promise<void>;
  listIncompleteExecutions(): Promise<Execution[]>;

  /**
   * Transactional execution-level idempotency helper.
   * Durable starts rely on this to atomically create the execution and claim
   * the dedupe mapping in one store operation.
   */
  createExecutionWithIdempotencyKey(params: {
    execution: Execution;
    workflowKey: string;
    idempotencyKey: string;
  }): Promise<
    | { created: true; executionId: string }
    | { created: false; executionId: string }
  >;

  /**
   * Atomically closes the prior run as `continued_as_new` (with its forward
   * link) and creates the successor execution (with its back-link).
   *
   * The commit only applies while the prior run is still `running`: a racing
   * pause/cancel that already moved it resolves `false` so the continuation
   * is dropped instead of overwriting the operator's decision.
   *
   * The same commit must move every queued signal record of the prior run
   * onto the successor in FIFO order, including records that exceed the
   * current enqueue limit.
   *
   * Optional for backward compatibility: existing custom stores keep
   * compiling and running without it. Using continue-as-new against a store
   * that lacks this method fails fast with a clear lifecycle error.
   */
  createContinuedExecution?(params: {
    priorExecution: Execution;
    successorExecution: Execution;
  }): Promise<boolean>;

  /**
   * Reads the workflow-owned typed state record for one execution.
   * Resolves `null` until state is first saved.
   *
   * Optional for backward compatibility; using workflow state against a
   * store that lacks these methods fails fast with a clear lifecycle error.
   */
  getWorkflowState?<TState = unknown>(
    executionId: string,
  ): Promise<WorkflowState<TState> | null>;
  /**
   * Persists the workflow-owned typed state record for one execution,
   * replacing any previous record. See `getWorkflowState` for optionality.
   */
  saveWorkflowState?(state: WorkflowState): Promise<void>;

  // Enhanced querying for operator tooling
  /** Reads one payload-free metadata projection without loading the execution payload. */
  getExecutionState?(
    executionId: string,
  ): Promise<DurableExecutionState | null>;
  listExecutions(options?: ListExecutionsOptions): Promise<Execution[]>;
  /** Indexed, payload-free query for dashboards. Must not scan execution payloads. */
  listExecutionStates?(
    options: Pick<
      ListExecutionsOptions,
      "workflowKey" | "status" | "limit" | "cursor"
    >,
  ): Promise<DurableExecutionState[]>;
  /** Resumable metadata-index backfill; call until nextCursor is null. */
  rebuildExecutionIndex?(options: {
    cursor?: string;
    limit?: number;
  }): Promise<{ nextCursor: string | null }>;
  listStepResults(executionId: string): Promise<StepResult[]>;
  appendAuditEntry?(entry: DurableAuditEntry): Promise<void>;
  listAuditEntries?(
    executionId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<DurableAuditEntry[]>;

  // Operator API
  retryRollback?(executionId: string): Promise<void>;
  skipStep?(executionId: string, stepId: string): Promise<void>;
  forceFail?(
    executionId: string,
    error: { message: string; stack?: string },
  ): Promise<void>;
  editStepResult?(
    executionId: string,
    stepId: string,
    newResult: unknown,
  ): Promise<void>;

  getStepResult(
    executionId: string,
    stepId: string,
  ): Promise<StepResult | null>;
  saveStepResult(result: StepResult): Promise<void>;
  /**
   * Atomically completes a sleeping step if its checkpoint still points at
   * `timerId`, clearing matching `execution.current` and returning the execution
   * metadata for optional audit logging.
   */
  commitSleepTimer?(params: {
    executionId: string;
    stepId: string;
    timerId: string;
    completedAt: Date;
  }): Promise<{ completed: boolean; execution: Execution | null }>;
  /**
   * Signal journaling is part of the core durable contract because live
   * delivery and `waitForSignal()` both rely on it.
   */
  getSignalState(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalState | null>;
  /** Lists every persisted signal journal for one execution, when supported. */
  listSignalStates?(executionId: string): Promise<DurableSignalState[]>;
  appendSignalRecord(
    executionId: string,
    signalId: string,
    record: DurableSignalRecord,
  ): Promise<void>;
  /**
   * Legacy storage primitive that appends to both signal history and the queued FIFO.
   * New service-level signals require a registered waiter.
   */
  bufferSignalRecord(
    executionId: string,
    signalId: string,
    record: DurableQueuedSignalRecord,
  ): Promise<void>;
  /**
   * Appends a queued signal record in FIFO order.
   *
   * Queued signal records are append-only because repeated identical signals
   * must remain observable and replayable.
   */
  enqueueQueuedSignalRecord(
    executionId: string,
    signalId: string,
    record: DurableQueuedSignalRecord,
  ): Promise<void>;
  consumeQueuedSignalRecord(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalRecord | null>;
  /**
   * Atomically consumes the next buffered signal record for the signal implied
   * by `stepResult` and persists the supplied completed step result.
   */
  consumeBufferedSignalForStep(
    stepResult: StepResult,
  ): Promise<DurableSignalRecord | null>;
  /**
   * Signal waiter indexing is part of the core durable contract.
   * `waitForSignal()` and live signal delivery rely on deterministic waiter ordering.
   */
  upsertSignalWaiter(waiter: DurableSignalWaiter): Promise<void>;
  /**
   * Returns the next signal waiter without removing it so callers can validate
   * and durably commit the completion before deleting the waiter.
   */
  peekNextSignalWaiter(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalWaiter | null>;
  /**
   * Atomically verifies the execution is still live and completes its
   * registered signal waiter by persisting the supplied step
   * result, journaling the delivered signal, deleting the waiter, and cleaning
   * up the optional timeout timer. Returns false when the waiter/step no longer
   * matches an active waiting signal and the caller should re-check state.
   */
  commitSignalDelivery?(params: SignalDeliveryCommit): Promise<boolean>;
  /**
   * Commits signal delivery and the supplied pending resume timer in one write.
   * Returns false without scheduling the timer if the waiter is no longer live.
   */
  commitSignalDeliveryAndWake?(
    params: SignalDeliveryCommit,
    resumeTimer: Timer,
  ): Promise<boolean>;
  takeNextSignalWaiter(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalWaiter | null>;
  deleteSignalWaiter(
    executionId: string,
    signalId: string,
    stepId: string,
  ): Promise<void>;

  upsertExecutionWaiter(waiter: DurableExecutionWaiter): Promise<void>;
  listExecutionWaiters(
    targetExecutionId: string,
  ): Promise<DurableExecutionWaiter[]>;
  commitExecutionWaiterCompletion?(params: {
    targetExecutionId: string;
    executionId: string;
    stepId: string;
    stepResult: StepResult;
    timerId?: string;
    /**
     * The target the waiting step still references, read back under the same
     * wait lock. Followed waits keep the waited-on root in the step while the
     * waiter is registered on the continuation tip, so the commit must accept
     * a step waiting on either `targetExecutionId` or this root. Stores that
     * support continue-as-new must honor this field; older custom stores that
     * ignore it cannot resolve waits across continuations.
     */
    waitTargetExecutionId?: string;
  }): Promise<boolean>;
  deleteExecutionWaiter(
    targetExecutionId: string,
    executionId: string,
    stepId: string,
  ): Promise<void>;

  createTimer(timer: Timer): Promise<void>;
  getReadyTimers(now?: Date): Promise<Timer[]>;
  /**
   * Atomically claims up to `limit` ready timers for the given worker and
   * returns their payloads in ready-order.
   *
   * Intended for bounded polling loops so multiple workers do not all fan out
   * over the same full ready set before claims are applied.
   *
   * This is part of the required store contract when durable polling is
   * enabled. `PollingManager` uses it to refill only the worker's available
   * local slots instead of draining the entire ready backlog at once.
   */
  claimReadyTimers(
    now: Date,
    limit: number,
    workerId: string,
    ttlMs: number,
  ): Promise<Timer[]>;
  markTimerFired(timerId: string): Promise<void>;
  /**
   * Atomically claim a timer for processing. Returns true if claimed, false if already claimed.
   * Used for distributed timer coordination to ensure only one worker processes each timer.
   * @param timerId The ID of the timer to claim
   * @param workerId A unique identifier for the worker claiming the timer
   * @param ttlMs Time-to-live in milliseconds for the claim (in case worker dies)
   */
  claimTimer?(
    timerId: string,
    workerId: string,
    ttlMs: number,
  ): Promise<boolean>;
  /**
   * Renews an active timer claim when the same worker is still handling it.
   * Allows long-running timer handlers to retain ownership until they finish.
   */
  renewTimerClaim?(
    timerId: string,
    workerId: string,
    ttlMs: number,
  ): Promise<boolean>;
  /**
   * Releases a timer claim without mutating the timer record itself.
   * Used when recurring schedules re-arm the same stable timer id for their
   * next occurrence and the old lease must not block the new fire.
   */
  releaseTimerClaim?(timerId: string, workerId: string): Promise<boolean>;
  /**
   * Atomically finalizes a claimed timer only if `workerId` still owns the
   * timer-claim lease. Returns false when ownership was already lost.
   */
  finalizeClaimedTimer?(timerId: string, workerId: string): Promise<boolean>;
  deleteTimer(timerId: string): Promise<void>;

  createSchedule(schedule: Schedule): Promise<void>;
  getSchedule(id: string): Promise<Schedule | null>;
  updateSchedule(id: string, updates: ScheduleUpdate): Promise<void>;
  /**
   * Atomically persists the active schedule record together with its current
   * pending timer so recurring schedule state cannot diverge mid-update.
   */
  saveScheduleWithTimer(schedule: Schedule, timer: Timer): Promise<void>;
  deleteSchedule(id: string): Promise<void>;
  listSchedules(): Promise<Schedule[]>;
  listActiveSchedules(): Promise<Schedule[]>;

  // Operator helpers
  listStuckExecutions?(): Promise<Execution[]>;

  init?(): Promise<void>;
  dispose?(): Promise<void>;

  acquireLock?(resource: string, ttlMs: number): Promise<string | null>;
  /**
   * Renews an existing lock if and only if `lockId` still owns `resource`.
   * Returns true when renewed, false when lock is missing/expired/re-owned.
   */
  renewLock?(resource: string, lockId: string, ttlMs: number): Promise<boolean>;
  releaseLock?(resource: string, lockId: string): Promise<void>;
}
