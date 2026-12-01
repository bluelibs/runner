import { createCheckpointExecution } from "./RedisStore.checkpoint";
import type { DurableCheckpointBranch } from "../core/interfaces/history";
import { createIORedisClient } from "../optionalDeps/ioredis";
import {
  collectCompletedHistory,
  collectExpiredReceipts,
} from "./RedisStore.retention";
import type {
  DurableQueuedSignalRecord,
  DurableExecutionState,
  DurableExecutionWaiter,
  DurableSignalRecord,
  DurableSignalState,
  DurableSignalWaiter,
  Execution,
  Schedule,
  StepResult,
  Timer,
  WorkflowState,
} from "../core/types";
import type {
  ExpectedExecutionStatuses,
  IDurableStore,
  ListExecutionsOptions,
  ScheduleUpdate,
  SignalDeliveryCommit,
} from "../core/interfaces/store";
import type { DurableAuditEntry } from "../core/audit";
import {
  RedisStoreRuntime,
  type RedisClient,
  type RedisPipeline,
  type RedisStoreConfig,
} from "./RedisStore.runtime";
import * as executionStateOps from "./RedisStore.executionState";
import * as continuationOps from "./RedisStore.continuation";
import * as executionViewOps from "./RedisStore.executionViews";
import * as signalStateOps from "./RedisStore.signalState";
import * as executionWaiterOps from "./RedisStore.executionWaiters";
import * as signalWaiterOps from "./RedisStore.signalWaiters";
import * as timerOps from "./RedisStore.timers";
import * as schedulingOps from "./RedisStore.scheduling";
import * as executionIndexOps from "./RedisStore.executionIndex";
import * as workflowStateOps from "./RedisStore.workflowState";
import type { DurableExecutionOwnership } from "../core/interfaces/ownership";
import { scopeExecutionStore } from "./ownership";
import { getExecutionTimers } from "./RedisStore.recovery";
import * as historyOps from "./RedisStore.history";
import type {
  DurableHistoryEntry,
  DurableHistoryUpdate,
} from "../core/interfaces/history";
import * as commandOps from "./RedisStore.commands";
import type { DurableCommandRecord } from "../core/interfaces/commands";
import { rescheduleCommandTimer } from "./RedisStore.commandTimer";

export type { RedisClient, RedisPipeline, RedisStoreConfig };

export class RedisStore implements IDurableStore {
  /** Redis stores can be shared concurrently across multiple worker processes. */
  readonly isSharedAcrossProcesses = true;

  /** Atomically commits a checkpoint branch under source execution ownership. */
  async createCheckpointExecution(
    branch: DurableCheckpointBranch,
  ): Promise<boolean> {
    return createCheckpointExecution(this.runtime, branch);
  }

  /** Atomically admits a request and its FIFO membership. */
  async enqueueCommand(
    command: DurableCommandRecord,
  ): Promise<DurableCommandRecord> {
    return commandOps.enqueueCommand(this.runtime, command);
  }
  /** Reschedules a pending command FIFO atomically with timer indexes. */
  async rescheduleCommandTimer(id: string, fireAt: Date): Promise<boolean> {
    return rescheduleCommandTimer(this.runtime, id, fireAt);
  }
  /** Reads a retained receipt. */
  async getCommand(id: string): Promise<DurableCommandRecord | null> {
    return commandOps.getCommand(this.runtime, id);
  }
  /** Reads the next request without removing it. */
  async getNextCommand(id: string): Promise<DurableCommandRecord | null> {
    return commandOps.getNextCommand(this.runtime, id);
  }
  /** Updates only the live head, fenced by the attempt's execution lease. */
  async saveCommand(command: DurableCommandRecord): Promise<boolean> {
    return commandOps.saveCommand(this.runtime, command);
  }
  /** Commits a receipt and optional staged state atomically. */
  async completeCommand(
    command: DurableCommandRecord,
    expected?: Execution,
  ): Promise<boolean> {
    return commandOps.completeCommand(this.runtime, command, expected);
  }
  /** Atomically assigns operation order under the execution lease. */
  async recordExecutionHistory(
    id: string,
    update: DurableHistoryUpdate,
  ): Promise<void> {
    await historyOps.recordExecutionHistory(this.runtime, id, update);
  }
  /** Reads captured operation metadata for reset and replay tooling. */
  async listExecutionHistory(id: string): Promise<DurableHistoryEntry[]> {
    return historyOps.listExecutionHistory(this.runtime, id);
  }
  /** Scopes mutations to their execution lease without affecting other callers. */
  withExecutionOwnership(owner: DurableExecutionOwnership): IDurableStore {
    return scopeExecutionStore(this, (operation) =>
      this.runtime.withOwnership(owner, operation),
    );
  }

  /** Redis expires the lease on the server, independently of worker clocks. */
  async hasExecutionLease(executionId: string): Promise<boolean> {
    return (
      this.runtime.parseRedisString(
        await this.runtime.redis.get(
          this.runtime.lockKey(`execution:${executionId}`),
        ),
      ) !== null
    );
  }

  /** Uses execution-local timer membership, backfilling older timer records once. */
  async getExecutionTimers(executionId: string): Promise<Timer[]> {
    return getExecutionTimers(this.runtime, executionId);
  }
  /** Collects due successful history while preserving completion receipts. */
  async collectCompletedHistory(now: Date, limit: number): Promise<number> {
    return collectCompletedHistory(this.runtime, now, limit);
  }
  /** Expires due completion receipts and dependent execution records. */
  async collectExpiredReceipts(now: Date, limit: number): Promise<number> {
    return collectExpiredReceipts(this.runtime, now, limit);
  }
  /** Reads only metadata for an exact execution storage identity. */
  async getExecutionState(id: string): Promise<DurableExecutionState | null> {
    return executionIndexOps.getExecutionState(this.runtime, id);
  }

  /** Reads a bounded page from atomic metadata indexes without execution payloads. */
  async listExecutionStates(
    options: ListExecutionsOptions = {},
  ): Promise<DurableExecutionState[]> {
    return executionIndexOps.listExecutionStates(this.runtime, options);
  }

  /** Resumable one-time backfill for executions written before metadata indexing. */
  async rebuildExecutionIndex(
    options: { cursor?: string; limit?: number } = {},
  ): Promise<{ nextCursor: string | null }> {
    return executionIndexOps.rebuildExecutionIndex(this.runtime, options);
  }

  private readonly runtime: RedisStoreRuntime;

  constructor(config: RedisStoreConfig) {
    const ownsRedisClient =
      typeof config.redis === "string" ||
      config.redis === undefined ||
      config.disposeProvidedClient === true;
    const redis =
      typeof config.redis === "string" || config.redis === undefined
        ? (createIORedisClient(config.redis) as RedisClient)
        : config.redis;

    this.runtime = new RedisStoreRuntime(
      redis,
      config.prefix || "durable:",
      ownsRedisClient,
      config.serializer,
    );
  }

  async createExecutionWithIdempotencyKey(params: {
    execution: Execution;
    workflowKey: string;
    idempotencyKey: string;
  }): Promise<
    | { created: true; executionId: string }
    | { created: false; executionId: string }
  > {
    return await executionStateOps.createExecutionWithIdempotencyKey(
      this.runtime,
      params,
    );
  }

  async saveExecution(execution: Execution): Promise<void> {
    await executionStateOps.saveExecution(this.runtime, execution);
  }

  async saveExecutionIfStatus(
    execution: Execution,
    expectedStatuses: ExpectedExecutionStatuses,
  ): Promise<boolean> {
    return await executionStateOps.saveExecutionIfStatus(
      this.runtime,
      execution,
      expectedStatuses,
    );
  }

  async getExecution(id: string): Promise<Execution | null> {
    return await executionStateOps.getExecution(this.runtime, id);
  }

  async updateExecution(
    id: string,
    updates: Partial<Execution>,
  ): Promise<void> {
    await executionStateOps.updateExecution(this.runtime, id, updates);
  }

  async createContinuedExecution(params: {
    priorExecution: Execution;
    successorExecution: Execution;
  }): Promise<boolean> {
    return await continuationOps.createContinuedExecution(this.runtime, params);
  }

  async getWorkflowState<TState = unknown>(
    executionId: string,
  ): Promise<WorkflowState<TState> | null> {
    return await workflowStateOps.getWorkflowState<TState>(
      this.runtime,
      executionId,
    );
  }

  async saveWorkflowState(state: WorkflowState): Promise<void> {
    await workflowStateOps.saveWorkflowState(this.runtime, state);
  }

  async listIncompleteExecutions(): Promise<Execution[]> {
    return await executionStateOps.listIncompleteExecutions(this.runtime);
  }

  async listStuckExecutions(): Promise<Execution[]> {
    return await executionStateOps.listStuckExecutions(this.runtime);
  }

  async retryRollback(executionId: string): Promise<void> {
    await executionStateOps.retryRollback(this.runtime, executionId);
  }

  async skipStep(executionId: string, stepId: string): Promise<void> {
    await executionStateOps.skipStep(this.runtime, executionId, stepId);
  }

  async forceFail(
    executionId: string,
    error: { message: string; stack?: string },
  ): Promise<void> {
    await executionStateOps.forceFail(this.runtime, executionId, error);
  }

  async editStepResult(
    executionId: string,
    stepId: string,
    newResult: unknown,
  ): Promise<void> {
    await executionStateOps.editStepResult(
      this.runtime,
      executionId,
      stepId,
      newResult,
    );
  }

  async listExecutions(
    options: ListExecutionsOptions = {},
  ): Promise<Execution[]> {
    return await executionViewOps.listExecutions(this.runtime, options);
  }

  async listStepResults(executionId: string): Promise<StepResult[]> {
    return await executionViewOps.listStepResults(this.runtime, executionId);
  }

  async appendAuditEntry(entry: DurableAuditEntry): Promise<void> {
    await executionViewOps.appendAuditEntry(this.runtime, entry);
  }

  async listAuditEntries(
    executionId: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<DurableAuditEntry[]> {
    return await executionViewOps.listAuditEntries(
      this.runtime,
      executionId,
      options,
    );
  }

  async getStepResult(
    executionId: string,
    stepId: string,
  ): Promise<StepResult | null> {
    return await executionViewOps.getStepResult(
      this.runtime,
      executionId,
      stepId,
    );
  }

  async saveStepResult(result: StepResult): Promise<void> {
    await executionViewOps.saveStepResult(this.runtime, result);
  }

  async getSignalState(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalState | null> {
    return await signalStateOps.getSignalState(
      this.runtime,
      executionId,
      signalId,
    );
  }

  /** Lists every signal journal retained for one execution. */
  async listSignalStates(executionId: string): Promise<DurableSignalState[]> {
    return await signalStateOps.listSignalStates(this.runtime, executionId);
  }

  async appendSignalRecord(
    executionId: string,
    signalId: string,
    record: DurableSignalRecord,
  ): Promise<void> {
    await signalStateOps.appendSignalRecord(
      this.runtime,
      executionId,
      signalId,
      record,
    );
  }

  async bufferSignalRecord(
    executionId: string,
    signalId: string,
    record: DurableQueuedSignalRecord,
  ): Promise<void> {
    await signalStateOps.bufferSignalRecord(
      this.runtime,
      executionId,
      signalId,
      record,
    );
  }

  async enqueueQueuedSignalRecord(
    executionId: string,
    signalId: string,
    record: DurableQueuedSignalRecord,
  ): Promise<void> {
    await signalStateOps.enqueueQueuedSignalRecord(
      this.runtime,
      executionId,
      signalId,
      record,
    );
  }

  async consumeQueuedSignalRecord(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalRecord | null> {
    return await signalStateOps.consumeQueuedSignalRecord(
      this.runtime,
      executionId,
      signalId,
    );
  }

  async consumeBufferedSignalForStep(
    stepResult: StepResult,
  ): Promise<DurableSignalRecord | null> {
    return await signalStateOps.consumeBufferedSignalForStep(
      this.runtime,
      stepResult,
    );
  }

  async upsertSignalWaiter(waiter: DurableSignalWaiter): Promise<void> {
    await signalWaiterOps.upsertSignalWaiter(this.runtime, waiter);
  }

  async peekNextSignalWaiter(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalWaiter | null> {
    return await signalWaiterOps.peekNextSignalWaiter(
      this.runtime,
      executionId,
      signalId,
    );
  }

  async commitSignalDelivery(params: SignalDeliveryCommit): Promise<boolean> {
    return signalWaiterOps.commitSignalDelivery(this.runtime, params);
  }

  async commitSignalDeliveryAndWake(
    params: SignalDeliveryCommit,
    resumeTimer: Timer,
  ): Promise<boolean> {
    return signalWaiterOps.commitSignalDelivery(
      this.runtime,
      params,
      resumeTimer,
    );
  }

  async takeNextSignalWaiter(
    executionId: string,
    signalId: string,
  ): Promise<DurableSignalWaiter | null> {
    return await signalWaiterOps.takeNextSignalWaiter(
      this.runtime,
      executionId,
      signalId,
    );
  }

  async deleteSignalWaiter(
    executionId: string,
    signalId: string,
    stepId: string,
  ): Promise<void> {
    await signalWaiterOps.deleteSignalWaiter(
      this.runtime,
      executionId,
      signalId,
      stepId,
    );
  }

  async upsertExecutionWaiter(waiter: DurableExecutionWaiter): Promise<void> {
    await executionWaiterOps.upsertExecutionWaiter(this.runtime, waiter);
  }

  async listExecutionWaiters(
    targetExecutionId: string,
  ): Promise<DurableExecutionWaiter[]> {
    return await executionWaiterOps.listExecutionWaiters(
      this.runtime,
      targetExecutionId,
    );
  }

  async commitExecutionWaiterCompletion(params: {
    targetExecutionId: string;
    executionId: string;
    stepId: string;
    stepResult: StepResult;
    timerId?: string;
    waitTargetExecutionId?: string;
  }): Promise<boolean> {
    return await executionWaiterOps.commitExecutionWaiterCompletion(
      this.runtime,
      params,
    );
  }

  async deleteExecutionWaiter(
    targetExecutionId: string,
    executionId: string,
    stepId: string,
  ): Promise<void> {
    await executionWaiterOps.deleteExecutionWaiter(
      this.runtime,
      targetExecutionId,
      executionId,
      stepId,
    );
  }

  async createTimer(timer: Timer): Promise<void> {
    await timerOps.createTimer(this.runtime, timer);
  }

  async getReadyTimers(now: Date = new Date()): Promise<Timer[]> {
    return await timerOps.getReadyTimers(this.runtime, now);
  }

  async claimReadyTimers(
    now: Date,
    limit: number,
    workerId: string,
    ttlMs: number,
  ): Promise<Timer[]> {
    return await timerOps.claimReadyTimers(
      this.runtime,
      now,
      limit,
      workerId,
      ttlMs,
    );
  }

  async markTimerFired(timerId: string): Promise<void> {
    await timerOps.markTimerFired(this.runtime, timerId);
  }

  async deleteTimer(timerId: string): Promise<void> {
    await timerOps.deleteTimer(this.runtime, timerId);
  }

  async claimTimer(
    timerId: string,
    workerId: string,
    ttlMs: number,
  ): Promise<boolean> {
    return await timerOps.claimTimer(this.runtime, timerId, workerId, ttlMs);
  }

  async renewTimerClaim(
    timerId: string,
    workerId: string,
    ttlMs: number,
  ): Promise<boolean> {
    return await timerOps.renewTimerClaim(
      this.runtime,
      timerId,
      workerId,
      ttlMs,
    );
  }

  async releaseTimerClaim(timerId: string, workerId: string): Promise<boolean> {
    return await timerOps.releaseTimerClaim(this.runtime, timerId, workerId);
  }

  async finalizeClaimedTimer(
    timerId: string,
    workerId: string,
  ): Promise<boolean> {
    return await timerOps.finalizeClaimedTimer(this.runtime, timerId, workerId);
  }

  async commitSleepTimer(params: {
    executionId: string;
    stepId: string;
    timerId: string;
    completedAt: Date;
  }): Promise<{ completed: boolean; execution: Execution | null }> {
    return await timerOps.commitSleepTimer(this.runtime, params);
  }

  async createSchedule(schedule: Schedule): Promise<void> {
    await schedulingOps.createSchedule(this.runtime, schedule);
  }

  async getSchedule(id: string): Promise<Schedule | null> {
    return await schedulingOps.getSchedule(this.runtime, id);
  }

  async updateSchedule(id: string, updates: ScheduleUpdate): Promise<void> {
    await schedulingOps.updateSchedule(this.runtime, id, updates);
  }

  async saveScheduleWithTimer(schedule: Schedule, timer: Timer): Promise<void> {
    await schedulingOps.saveScheduleWithTimer(this.runtime, schedule, timer);
  }

  async deleteSchedule(id: string): Promise<void> {
    await schedulingOps.deleteSchedule(this.runtime, id);
  }

  async listSchedules(): Promise<Schedule[]> {
    return await schedulingOps.listSchedules(this.runtime);
  }

  async listActiveSchedules(): Promise<Schedule[]> {
    return await schedulingOps.listActiveSchedules(this.runtime);
  }

  async acquireLock(resource: string, ttlMs: number): Promise<string | null> {
    return await this.runtime.withoutOwnership(() =>
      schedulingOps.acquireLock(this.runtime, resource, ttlMs),
    );
  }

  async releaseLock(resource: string, lockId: string): Promise<void> {
    await this.runtime.withoutOwnership(() =>
      schedulingOps.releaseLock(this.runtime, resource, lockId),
    );
  }

  async renewLock(
    resource: string,
    lockId: string,
    ttlMs: number,
  ): Promise<boolean> {
    return await this.runtime.withoutOwnership(() =>
      schedulingOps.renewLock(this.runtime, resource, lockId, ttlMs),
    );
  }

  async dispose(): Promise<void> {
    if (this.runtime.ownsRedisClient) {
      await this.runtime.redis.quit();
    }
  }
}
