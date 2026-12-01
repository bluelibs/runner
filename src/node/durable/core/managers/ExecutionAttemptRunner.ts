import type { CommandManager } from "./CommandManager";
import { AsyncLocalStorage } from "node:async_hooks";
import type { IDurableStore } from "../interfaces/store";
import type { IEventBus } from "../interfaces/bus";
import type {
  DurableServiceConfig,
  ExecutionDispatchOptions,
  ExecutionDispatchResult,
  ITaskExecutor,
} from "../interfaces/service";
import type { ITask } from "../../../../types/task";
import type { ContinueAsNewOptions } from "../interfaces/context";
import { ExecutionStatus, isExecutionTerminal, type Execution } from "../types";
import type { TaskRegistry } from "./TaskRegistry";
import type { AuditLogger } from "./AuditLogger";
import type { DurableContext } from "../DurableContext";
import { acquireStoreLock } from "../locking";
import { createExecutionId, sleepMs } from "../utils";
import {
  type ExecutionLockState,
  createExecutionLockState,
  assertStoreLockOwnership,
  startLockHeartbeat,
  markExecutionLockLost,
} from "./ExecutionManager.locking";
import {
  type ExecutionCancellationState,
  getCancellationState,
  finalizeCancellationIfRequested,
  transitionRunningExecutionToCancelled as transitionRunningToCancelledFn,
} from "./ExecutionManager.cancellation";
import { isExecutionRetryDelayed } from "./executionRetryTiming";
import {
  transitionExecutionToRunning as transitionToRunningFn,
  transitionExecutionToFailed as transitionToFailedFn,
  completeExecutionAttempt as completeAttemptFn,
  suspendExecutionAttempt as suspendAttemptFn,
  scheduleExecutionRetry as scheduleRetryFn,
} from "./ExecutionManager.transitions";
import {
  type ExecutionAttemptGuards,
  type TaskAttemptOutcome,
  type ExecutionErrorInfo,
  createExecutionAttemptGuards as createGuardsFn,
  createExecutionContext as createContextFn,
  runTaskAttempt as runTaskAttemptFn,
  handleExecutionAttemptError as handleAttemptErrorFn,
  toExecutionErrorInfo,
} from "./ExecutionManager.attempt";
import { ValidationHelper } from "../../../../models/middleware/ValidationHelper";
import {
  logExecutionStatusChange,
  type ExecutionPersistenceDeps,
} from "./ExecutionManager.persistence";
import { continueExecutionAsNew as continueAsNewFlow } from "./ExecutionManager.continueAsNew";
import type { AttemptCancellationController } from "./AttemptCancellationController";
import { WorkflowAdmissionController } from "./WorkflowAdmissionController";
import { redriveAfterLockRelease } from "./ExecutionAttemptRunner.redrive";

type AnyTask = ITask<any, Promise<any>, any, any, any, any>;

export interface ExecutionAttemptRunnerDeps {
  store: IDurableStore;
  eventBus: IEventBus;
  taskRegistry: TaskRegistry;
  auditLogger: AuditLogger;
  cancellation: AttemptCancellationController;
  taskExecutor?: ITaskExecutor;
  contextProvider?: DurableServiceConfig["contextProvider"];
  audit?: DurableServiceConfig["audit"];
  determinism?: DurableServiceConfig["determinism"];
  notifyFinished: (execution: Execution) => Promise<void>;
  startExecution: (
    task: AnyTask,
    input: unknown,
    options?: { parentExecutionId?: string },
  ) => Promise<string>;
  getTaskWorkflowKey: (task: AnyTask) => string;
  assertTaskExecutorConfigured: () => void;
  persistence: ExecutionPersistenceDeps;
}

/**
 * Runs a single durable execution attempt under a store lock: acquires the
 * lock, resolves the workflow task, transitions the execution through
 * running/completed/failed/sleeping/retrying, and interprets suspension and
 * cancellation. Split from {@link ExecutionManager} so the coordinator only
 * owns the public service API and wiring.
 */
export class ExecutionAttemptRunner {
  /** @internal Set once by the service after manager composition. */
  commands?: CommandManager;
  private readonly executionStores = new AsyncLocalStorage<IDurableStore>();

  constructor(private readonly deps: ExecutionAttemptRunnerDeps) {}

  private get store(): IDurableStore {
    return this.executionStores.getStore() ?? this.deps.store;
  }

  async processExecution(
    executionId: string,
    options?: ExecutionDispatchOptions,
  ): Promise<ExecutionDispatchResult> {
    const snapshot = await this.deps.store.getExecution(executionId);
    if (!snapshot) return;
    if (isExecutionTerminal(snapshot.status)) return;
    // Paused executions ignore stale queue messages and timer kicks until
    // resume restores their pre-pause status and re-kicks them.
    if (snapshot.status === ExecutionStatus.Paused) return;

    const lockResource = `execution:${executionId}`;
    const lockTtlMs = 30_000;
    const retryDelayMs = 1_000;
    const acquiredLock = await acquireStoreLock({
      store: this.deps.store,
      resource: lockResource,
      ttlMs: lockTtlMs,
      // The broker can redeliver before a crashed process's last store lease expires.
      maxAttempts: options?.waitForLease ? lockTtlMs / retryDelayMs + 1 : 1,
      retryDelayMs,
      sleep: sleepMs,
    });

    if (acquiredLock === null) {
      return options?.waitForLease || options?.reportLeaseUnavailable
        ? "lease-unavailable"
        : undefined;
    }

    const lockState = createExecutionLockState();
    lockState.lockId = acquiredLock.lockId;
    lockState.lockResource = lockResource;
    lockState.lockTtlMs = lockTtlMs;
    const stopHeartbeat = startLockHeartbeat({
      store: this.deps.store,
      lockResource,
      lockId: acquiredLock.lockId,
      lockTtlMs,
      lockState,
    });

    let lockedSnapshot: Execution<unknown, unknown> | null = null;
    let commandAtStart: string | null = null;
    try {
      const store =
        acquiredLock.lockId !== "no-lock" &&
        this.deps.store.withExecutionOwnership
          ? this.deps.store.withExecutionOwnership({
              executionId,
              lockId: acquiredLock.lockId,
              onLost: () => {
                throw markExecutionLockLost(lockState, lockResource);
              },
            })
          : this.deps.store;
      lockedSnapshot = await this.executionStores.run(store, async () => {
        commandAtStart =
          (await store.getNextCommand?.(executionId))?.id ?? null;
        return this.runUnderExecutionLock(
          executionId,
          lockState,
          commandAtStart,
          options,
        );
      });
    } catch (error) {
      if (!lockState.lost) throw error;
    } finally {
      stopHeartbeat();
      await acquiredLock.release();
    }

    await redriveAfterLockRelease({
      store: this.deps.store,
      lockedSnapshot,
      commandAtStart,
      lockState,
      shutdownInterruptionReason:
        this.deps.cancellation.getShutdownInterruptionReason(),
      kickoffExecution: this.deps.persistence.kickoffExecution,
    });
    if (lockState.lost && options) return "lease-unavailable";
  }

  /**
   * Body of {@link processExecution} while the execution lock is held.
   * Returns the record read right after acquiring the lock so the caller can
   * tell whether a pause/resume happened during its tenure.
   */
  private async runUnderExecutionLock(
    executionId: string,
    lockState: ExecutionLockState,
    commandAtStart: string | null,
    options?: ExecutionDispatchOptions,
  ): Promise<Execution<unknown, unknown> | null> {
    const snapshot = await this.store.getExecution(executionId);
    if (!snapshot) return null;
    if (isExecutionTerminal(snapshot.status)) return snapshot;
    if (snapshot.status === ExecutionStatus.Paused) return snapshot;
    const retryDelayed =
      options?.respectRetryBackoff &&
      (await isExecutionRetryDelayed(this.store, snapshot));
    const commands =
      snapshot.status === ExecutionStatus.Pending ? undefined : this.commands;
    if (
      retryDelayed &&
      (!commands ||
        commandAtStart === null ||
        !snapshot.workflowKey ||
        snapshot.inputNeedsValidation)
    ) {
      return snapshot;
    }

    if (!snapshot.workflowKey) {
      await this.transitionExecutionToFailed({
        execution: snapshot,
        from: snapshot.status,
        reason: "workflow_key_missing",
        error: { message: "Execution is missing its durable workflow key." },
      });
      return snapshot;
    }

    const task = this.deps.taskRegistry.find(
      snapshot.workflowKey,
      snapshot.workflowVersion,
    );
    if (!task && retryDelayed) return snapshot;
    if (!task && snapshot.workflowVersion !== undefined) {
      await this.store.createTimer({
        id: `version:${snapshot.id}:${createExecutionId()}`,
        executionId: snapshot.id,
        type: "retry",
        status: "pending",
        fireAt: new Date((this.store.getWorkflowTime?.() ?? Date.now()) + 1000),
      });
      return snapshot;
    }
    if (!task) {
      await this.transitionExecutionToFailed({
        execution: snapshot,
        from: snapshot.status,
        reason: "task_not_registered",
        error: {
          message: `Task not registered for workflow key: ${snapshot.workflowKey}`,
        },
      });
      return snapshot;
    }

    let execution = snapshot;
    if (execution.inputNeedsValidation) {
      const validated = await this.validateDeferredExecutionInput({
        execution,
        task,
      });
      if (!validated) {
        return snapshot;
      }
      execution = validated;
    }

    if (
      commands &&
      (commandAtStart !== null ||
        (await this.store.getNextCommand?.(executionId)))
    ) {
      const outcome = await commands.drain(
        execution,
        task,
        this.store,
        lockState,
      );
      // A parked head still owns a private state snapshot. A settled command
      // also must not make an advisory wake-up override workflow timing.
      if (outcome === "parked" || retryDelayed) return snapshot;
      const afterCommands = await this.store.getExecution(executionId);
      if (
        !afterCommands ||
        isExecutionTerminal(afterCommands.status) ||
        afterCommands.status === ExecutionStatus.Paused
      )
        return snapshot;
      execution = afterCommands;
    }

    const workflowAdmission = new WorkflowAdmissionController(this.store);
    const admission = await workflowAdmission.tryAdmit({
      task,
      workflowKey: execution.workflowKey,
      executionLockState: lockState,
      workflowAdmissionRetry: options?.workflowAdmissionRetry,
    });
    if (admission.kind === "deferred") {
      await workflowAdmission.defer(
        execution.id,
        admission.retryAfterMs,
        admission.workflowAdmissionRetry,
      );
      return snapshot;
    }

    try {
      await this.runExecutionAttempt(
        execution,
        task,
        lockState,
        admission.assertOwnership,
      );
    } finally {
      await admission.release();
    }
    return snapshot;
  }

  async runExecutionAttempt(
    execution: Execution<unknown, unknown>,
    task: AnyTask,
    executionLockState: ExecutionLockState,
    assertAdmissionOwnership?: () => Promise<void>,
  ): Promise<void> {
    const guards = this.createExecutionAttemptGuards(
      execution.id,
      executionLockState,
      assertAdmissionOwnership,
    );
    guards.assertLockOwnership();

    // Only resume owns the paused → runnable transition; a stale direct caller
    // must never flip a paused execution back to running.
    if (execution.status === ExecutionStatus.Paused) return;

    const initialCancellation = await guards.getCancellationState();
    if (initialCancellation) {
      if (
        execution.status === ExecutionStatus.Running ||
        execution.status === ExecutionStatus.Cancelling
      ) {
        await this.transitionRunningExecutionToCancelled({
          execution,
          reason: initialCancellation.reason,
          canPersistOutcome: guards.canPersistOutcome,
        });
      }
      return;
    }

    this.deps.assertTaskExecutorConfigured();

    const runningExecution =
      (await this.transitionExecutionToRunning(execution)) ?? null;
    if (!runningExecution) return;

    const attemptCancellation =
      await this.deps.cancellation.registerAttemptCancellation({
        executionId: runningExecution.id,
        pausedAt: runningExecution.pausedAt,
      });

    const context = this.createExecutionContext(
      runningExecution,
      task,
      guards.assertLockOwnership,
      attemptCancellation.signal,
      executionLockState,
    );

    try {
      const outcome = await this.runTaskAttempt({
        task,
        input: runningExecution.input,
        context,
        execution: runningExecution,
        raceWithLockLoss: guards.raceWithLockLoss,
        canPersistOutcome: guards.canPersistOutcome,
        abortAttempt: (reason) =>
          this.deps.cancellation.abortActiveAttempt(
            runningExecution.id,
            reason,
          ),
      });
      if (outcome.kind === "already-finalized") return;

      const cancellationState = await guards.getCancellationState();
      if (cancellationState) {
        await this.transitionRunningExecutionToCancelled({
          execution: runningExecution,
          reason: cancellationState.reason,
          canPersistOutcome: guards.canPersistOutcome,
        });
        return;
      }

      await this.completeExecutionAttempt(
        runningExecution,
        outcome.result,
        guards.canPersistOutcome,
      );
    } catch (error) {
      await this.handleExecutionAttemptError({
        error,
        runningExecution,
        guards,
        executionLockState,
      });
    } finally {
      attemptCancellation.stop();
    }
  }

  async assertStoreLockOwnership(lockState: ExecutionLockState): Promise<void> {
    await assertStoreLockOwnership({ store: this.store, lockState });
  }

  createExecutionContext(
    execution: Execution<unknown, unknown>,
    task: AnyTask,
    assertLockOwnership: () => void,
    cancellationSignal: AbortSignal,
    executionLockState?: ExecutionLockState,
  ): DurableContext {
    return createContextFn({
      store: this.store,
      eventBus: this.deps.eventBus,
      execution,
      task,
      assertLockOwnership,
      executionLockState,
      cancellationSignal,
      getShutdownInterruptionReason: () =>
        this.deps.cancellation.getShutdownInterruptionReason(),
      taskExecutor: this.deps.taskExecutor,
      getTaskKey: (task) => this.deps.taskRegistry.getTaskKey(task),
      auditConfig: this.deps.audit,
      determinismConfig: this.deps.determinism,
      startExecution: (childTask, input, options) =>
        this.deps.startExecution(childTask, input, options),
      getTaskWorkflowKey: (t) => this.deps.getTaskWorkflowKey(t),
    });
  }

  async runTaskAttempt(params: {
    task: AnyTask;
    input: unknown;
    context: DurableContext;
    execution: Execution<unknown, unknown>;
    raceWithLockLoss: <T>(promise: Promise<T>) => Promise<T>;
    canPersistOutcome: () => Promise<boolean>;
    abortAttempt: (reason: string) => void;
  }): Promise<TaskAttemptOutcome> {
    this.deps.assertTaskExecutorConfigured();
    return runTaskAttemptFn({
      ...params,
      taskExecutor: this.deps.taskExecutor!,
      contextProvider: this.deps.contextProvider,
      transitionToFailed: (p) => this.transitionExecutionToFailed(p),
    });
  }

  async transitionExecutionToRunning(
    execution: Execution<unknown, unknown>,
  ): Promise<Execution<unknown, unknown> | null> {
    return transitionToRunningFn({
      store: this.store,
      execution,
      logStatusChange: (p) => this.logStatusChange(p),
    });
  }

  /**
   * Validates input that crossed runtimes unchecked (a restart override
   * issued where the task is unknown, or a continue-as-new payload).
   * Invalid input fails the execution without running user code; valid or
   * unschema'd input clears the flag so later attempts run unchecked.
   */
  private async validateDeferredExecutionInput(params: {
    execution: Execution<unknown, unknown>;
    task: AnyTask;
  }): Promise<Execution<unknown, unknown> | null> {
    try {
      ValidationHelper.validateInput(
        params.execution.input,
        params.task.inputSchema,
        params.execution.workflowKey,
        "Task",
      );
    } catch (error) {
      await this.transitionExecutionToFailed({
        execution: params.execution,
        from: params.execution.status,
        reason: "invalid_input",
        error: toExecutionErrorInfo(error),
      });
      return null;
    }
    // Best-effort clear: a lost race just means the next attempt revalidates
    // the same (valid) input and clears the flag then. The cleared record is
    // returned so later transitions in this attempt don't resurrect the flag
    // from their stale snapshot.
    const cleared: Execution<unknown, unknown> = {
      ...params.execution,
      inputNeedsValidation: undefined,
      updatedAt: new Date(),
    };
    await this.store.saveExecutionIfStatus(cleared, [params.execution.status]);
    return cleared;
  }

  async transitionExecutionToFailed(params: {
    execution: Execution<unknown, unknown>;
    from: ExecutionStatus;
    reason:
      | "failed"
      | "timed_out"
      | "workflow_key_missing"
      | "task_not_registered"
      | "invalid_input"
      | "delivery_attempts_exhausted";
    error: { message: string; stack?: string; stepId?: string };
  }): Promise<void> {
    await transitionToFailedFn({
      store: this.store,
      ...params,
      logStatusChange: (p) => this.logStatusChange(p),
      notifyFinished: (e) => this.deps.notifyFinished(e),
      finalizeCancellation: (exec, can) =>
        this.finalizeCancellationIfRequested(exec, can),
    });
  }

  async completeExecutionAttempt(
    execution: Execution<unknown, unknown>,
    result: unknown,
    canPersistOutcome?: () => Promise<boolean>,
  ): Promise<void> {
    await completeAttemptFn({
      store: this.store,
      execution,
      result,
      canPersistOutcome,
      logStatusChange: (p) => this.logStatusChange(p),
      notifyFinished: (e) => this.deps.notifyFinished(e),
      finalizeCancellation: (exec, can) =>
        this.finalizeCancellationIfRequested(exec, can),
    });
  }

  async suspendExecutionAttempt(
    execution: Execution<unknown, unknown>,
    reason: string,
    canPersistOutcome?: () => Promise<boolean>,
  ): Promise<void> {
    await suspendAttemptFn({
      store: this.store,
      execution,
      reason,
      canPersistOutcome,
      logStatusChange: (p) => this.logStatusChange(p),
      finalizeCancellation: (exec, can) =>
        this.finalizeCancellationIfRequested(exec, can),
    });
  }

  async scheduleExecutionRetry(params: {
    runningExecution: Execution<unknown, unknown>;
    error: ExecutionErrorInfo;
    canPersistOutcome?: () => Promise<boolean>;
  }): Promise<void> {
    await scheduleRetryFn({
      store: this.store,
      ...params,
      logStatusChange: (p) => this.logStatusChange(p),
      finalizeCancellation: (exec, can) =>
        this.finalizeCancellationIfRequested(exec, can),
    });
  }

  async continueExecutionAsNew(params: {
    runningExecution: Execution<unknown, unknown>;
    nextInput: unknown;
    options?: ContinueAsNewOptions;
    canPersistOutcome?: () => Promise<boolean>;
  }): Promise<void> {
    await continueAsNewFlow({
      deps: {
        persistence: { ...this.deps.persistence, store: this.store },
        notifyFinished: (e) => this.deps.notifyFinished(e),
      },
      ...params,
      logStatusChange: (p) => this.logStatusChange(p),
      finalizeCancellation: (exec, can) =>
        this.finalizeCancellationIfRequested(exec, can),
    });
  }

  private async transitionRunningExecutionToCancelled(params: {
    execution: Execution<unknown, unknown>;
    reason: string;
    canPersistOutcome?: () => Promise<boolean>;
  }): Promise<void> {
    await transitionRunningToCancelledFn({
      store: this.store,
      ...params,
      logStatusChange: (p) => this.logStatusChange(p),
      notifyFinished: (e) => this.deps.notifyFinished(e),
    });
  }

  private async finalizeCancellationIfRequested(
    execution: Execution<unknown, unknown>,
    canPersistOutcome?: () => Promise<boolean>,
  ): Promise<boolean> {
    return finalizeCancellationIfRequested({
      store: this.store,
      executionId: execution.id,
      canPersistOutcome,
      transitionToCancelled: (p) =>
        this.transitionRunningExecutionToCancelled(p),
    });
  }

  private createExecutionAttemptGuards(
    executionId: string,
    lockState: ExecutionLockState,
    assertAdmissionOwnership?: () => Promise<void>,
  ): ExecutionAttemptGuards {
    return createGuardsFn({
      executionId,
      lockState,
      store: this.store,
      assertStoreLockOwnership: async (ls) => {
        await this.assertStoreLockOwnership(ls);
        await assertAdmissionOwnership?.();
      },
      getCancellationState: (exec) => this.getCancellationState(exec),
    });
  }

  private getCancellationState(
    execution: Execution<unknown, unknown> | null,
  ): ExecutionCancellationState | null {
    return getCancellationState(execution);
  }

  private async handleExecutionAttemptError(params: {
    error: unknown;
    runningExecution: Execution<unknown, unknown>;
    guards: ExecutionAttemptGuards;
    executionLockState: ExecutionLockState;
  }): Promise<void> {
    await handleAttemptErrorFn({
      ...params,
      settleCompensationFailure: async () => {
        const execution = await this.store.getExecution(
          params.runningExecution.id,
        );
        if (execution?.status !== ExecutionStatus.CompensationFailed)
          return false;
        await this.deps.notifyFinished(execution);
        return true;
      },
      getShutdownInterruptionReason: () =>
        this.deps.cancellation.getShutdownInterruptionReason(),
      transitionToCancelled: (p) =>
        this.transitionRunningExecutionToCancelled(p),
      transitionToFailed: (p) => this.transitionExecutionToFailed(p),
      suspendAttempt: (exec, reason, can) =>
        this.suspendExecutionAttempt(exec, reason, can),
      scheduleRetry: (p) => this.scheduleExecutionRetry(p),
      continueAsNew: (p) => this.continueExecutionAsNew(p),
    });
  }

  private async logStatusChange(params: {
    execution: Execution<unknown, unknown>;
    from: ExecutionStatus | null;
    to: ExecutionStatus;
    reason: string;
  }): Promise<void> {
    await logExecutionStatusChange(this.deps.auditLogger, params);
  }
}
