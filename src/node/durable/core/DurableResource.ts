import { followContinuedExecutionChain } from "./continuedChain";
import type {
  ExtractTaskInput,
  ResolveTaskOutput,
} from "../../../types/utilities";
import type { DurableCommandOptions } from "./interfaces/commands";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Store } from "../../../models/store/Store";
import type { IEventDefinition } from "../../../types/event";
import type { AnyTask, ITask } from "../../../types/task";
import type {
  IDurableContext,
  IDurableWorkflowContext,
  DurableStepContext,
} from "./interfaces/context";
import type {
  IDurableExecutionRepository,
  IDurableResource,
} from "./interfaces/resource";
import type {
  DurableStartAndWaitResult,
  EnsureScheduleOptions,
  ExecuteOptions,
  IDurableService,
  ReconcileSchedulesOptions,
  ReconcileSchedulesResult,
  RecoverReportType,
  RestartExecutionOptions,
  ScheduleOptions,
  StartAndWaitOptions,
  UpdateScheduleOptions,
} from "./interfaces/service";
import type { Schedule } from "./types";
import type { IDurableStore } from "./interfaces/store";
import { DurableOperator } from "./DurableOperator";
import { DurableExecutionRepository } from "./DurableExecutionRepository";
import { durableWorkflowTag } from "../tags/durableWorkflow.tag";
import { durableExecutionInvariantError } from "../../../errors";
import {
  resolveRequestedIdFromStore,
  toCanonicalDefinitionFromStore,
} from "../../../models/store/StoreLookup";

export type {
  DurableExecutionDateFilter,
  DurableExecutionFilters,
  DurableExecutionInputFilter,
  DurableExecutionQueryOptions,
  DurableExecutionRecord,
  DurableExecutionTreeNode,
  IDurableExecutionRepository,
  IDurableResource,
} from "./interfaces/resource";

/**
 * A Runner-facing wrapper around `DurableService` that exposes a per-instance
 * context store and the public durable API (`start`, `startAndWait`, `signal`, `wait`, etc.).
 *
 * This enables tasks to depend on a specific durable instance and call
 * `durable.use()` to access the per-execution durable context.
 */
export class DurableResource implements IDurableResource {
  private operatorInstance: DurableOperator | null = null;
  private readonly repositories = new Map<
    string,
    IDurableExecutionRepository<any, any>
  >();

  constructor(
    public readonly service: IDurableService,
    private readonly contextStorage: AsyncLocalStorage<IDurableContext>,
    private readonly store?: IDurableStore,
    private readonly runnerStore?: Store,
  ) {}

  get operator(): DurableOperator {
    if (!this.store) {
      durableExecutionInvariantError.throw({
        message:
          "Durable operator API is not available: store was not provided to DurableResource. Use a Runner durable workflow resource (for example `resources.memoryWorkflow.fork(...)` or `resources.redisWorkflow.fork(...)`) or construct a DurableOperator(store) directly.",
      });
    }
    if (!this.operatorInstance) {
      this.operatorInstance = new DurableOperator(
        this.store!,
        this.service.kickoffExecution?.bind(this.service),
      );
    }
    return this.operatorInstance;
  }

  /** @internal Backend access for integrations sharing durable execution ownership. */
  getStore(): IDurableStore {
    return this.current()?._getStore() ?? this.requireStoreForRepository();
  }

  /** Returns this runtime's active workflow context, when called within one. */
  current(): IDurableContext | undefined {
    return this.contextStorage.getStore();
  }

  use(): IDurableWorkflowContext {
    const durableContext = this.contextStorage.getStore();
    if (!durableContext) {
      return durableExecutionInvariantError.throw({
        message:
          "Durable context is not available. Did you call durable.use() outside a durable task execution?",
      });
    }
    // Built-in providers supply these controls; legacy adapter input contracts stay unchanged.
    return durableContext as IDurableWorkflowContext;
  }

  /** Reads active step controls from callbacks or nested Runner tasks. */
  useStep(): DurableStepContext {
    const step = this.current()?._currentStep?.();
    if (!step)
      return durableExecutionInvariantError.throw({
        message:
          "Durable step context is only available inside an active step.",
      });
    return step;
  }

  getWorkflows(): AnyTask[] {
    const runnerStore = this.requireRunnerStoreForWorkflowDiscovery();
    if (typeof runnerStore.getTagAccessor !== "function") {
      return durableExecutionInvariantError.throw({
        message:
          "Durable workflow discovery requires Store.getTagAccessor(tag).",
      });
    }

    const tasks = runnerStore
      .getTagAccessor(durableWorkflowTag)
      .tasks.map((entry) => entry.definition);

    return tasks.map((task) =>
      toCanonicalDefinitionFromStore(runnerStore, task),
    );
  }

  getRepository<TInput, TResult>(
    task: ITask<TInput, Promise<TResult>, any, any, any, any>,
  ): IDurableExecutionRepository<TInput, TResult> {
    const runnerStore = this.requireRunnerStoreForRepository();
    const taskId = resolveRequestedIdFromStore(runnerStore, task);

    if (!taskId) {
      return durableExecutionInvariantError.throw({
        message:
          `Durable repository API is not available for task "${task.id}": ` +
          "the task is not registered in the runtime store.",
      });
    }

    const cached = this.repositories.get(taskId);
    if (cached) {
      return cached as IDurableExecutionRepository<TInput, TResult>;
    }

    const repository = new DurableExecutionRepository({
      task,
      store: this.requireStoreForRepository(),
      operator: this.operator,
      runnerStore,
    });
    this.repositories.set(taskId, repository);

    return repository;
  }

  private requireRunnerStoreForRepository(): Store {
    const runnerStore = this.runnerStore;
    this.assertRunnerStore(
      runnerStore,
      "Durable repository API is not available: runner store was not provided to DurableResource. Use a Runner durable workflow resource (for example `resources.memoryWorkflow.fork(...)` or `resources.redisWorkflow.fork(...)`) instead of manually constructing DurableResource.",
    );
    return runnerStore;
  }

  private requireStoreForRepository(): IDurableStore {
    if (!this.store) {
      return durableExecutionInvariantError.throw({
        message:
          "Durable repository API is not available: store was not provided to DurableResource. Use a Runner durable workflow resource (for example `resources.memoryWorkflow.fork(...)` or `resources.redisWorkflow.fork(...)`) instead of manually constructing DurableResource.",
      });
    }

    return this.store;
  }

  private requireRunnerStoreForWorkflowDiscovery(): Store {
    const runnerStore = this.runnerStore;
    this.assertRunnerStore(
      runnerStore,
      "Durable workflow discovery is not available: runner store was not provided to DurableResource. Use a Runner durable workflow resource (for example `resources.memoryWorkflow.fork(...)` or `resources.redisWorkflow.fork(...)`) instead of manually constructing DurableResource.",
    );
    return runnerStore;
  }

  private assertRunnerStore(
    runnerStore: Store | undefined,
    message: string,
  ): asserts runnerStore is Store {
    if (!runnerStore) {
      durableExecutionInvariantError.throw({
        message,
      });
    }
  }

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
  start(
    task: string | ITask<any, Promise<any>, any, any, any, any>,
    input?: unknown,
    options?: ExecuteOptions,
  ): Promise<string> {
    if (typeof task === "string") {
      return this.service.start(task, input, options);
    }
    return this.service.start(task, input, options);
  }

  cancelExecution(executionId: string, reason?: string): Promise<void> {
    return this.service.cancelExecution(executionId, reason);
  }

  /**
   * Pauses a non-terminal execution; resume restores its pre-pause status.
   */
  pauseExecution(executionId: string): Promise<void> {
    return this.service.pauseExecution(executionId);
  }

  /**
   * Resumes a paused execution from its pause point.
   */
  resumeExecution(executionId: string): Promise<void> {
    return this.service.resumeExecution(executionId);
  }

  /**
   * Restarts a terminal or paused execution as a fresh run and returns the
   * new execution id.
   */
  restartExecution(
    executionId: string,
    options?: RestartExecutionOptions,
  ): Promise<string> {
    return this.service.restartExecution(executionId, options);
  }

  /**
   * Reads the live workflow-owned typed state for one execution.
   * Resolves `undefined` until the workflow first sets state; throws when the
   * execution does not exist.
   */
  getState<T>(executionId: string): Promise<T | undefined> {
    return this.service.getState<T>(executionId);
  }

  wait<TResult>(
    executionId: string,
    options?: { timeout?: number; waitPollIntervalMs?: number },
  ): Promise<TResult> {
    return this.service.wait<TResult>(executionId, options);
  }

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
  startAndWait(
    task: string | ITask<any, Promise<any>, any, any, any, any>,
    input?: unknown,
    options?: StartAndWaitOptions,
  ): Promise<DurableStartAndWaitResult<unknown>> {
    if (typeof task === "string") {
      return this.service.startAndWait(task, input, options);
    }
    return this.service.startAndWait(task, input, options);
  }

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
  schedule(
    task: string | ITask<any, Promise<any>, any, any, any, any>,
    input: unknown,
    options: ScheduleOptions,
  ): Promise<string> {
    if (typeof task === "string") {
      return this.service.schedule(task, input, options);
    }
    return this.service.schedule(task, input, options);
  }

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
  ensureSchedule(
    task: string | ITask<any, Promise<any>, any, any, any, any>,
    input: unknown,
    options: EnsureScheduleOptions & { id: string },
  ): Promise<string> {
    if (typeof task === "string") {
      return this.service.ensureSchedule(task, input, options);
    }
    return this.service.ensureSchedule(task, input, options);
  }

  /** Previews or applies a deployment's complete list of managed recurring schedules. */
  async reconcileSchedules(
    options: ReconcileSchedulesOptions,
  ): Promise<ReconcileSchedulesResult> {
    if (!this.service.reconcileSchedules) {
      return durableExecutionInvariantError.throw({
        message:
          "This durable service does not support schedule reconciliation.",
      });
    }
    return this.service.reconcileSchedules(options);
  }

  pauseSchedule(scheduleId: string): Promise<void> {
    return this.service.pauseSchedule(scheduleId);
  }

  resumeSchedule(scheduleId: string): Promise<void> {
    return this.service.resumeSchedule(scheduleId);
  }

  getSchedule(scheduleId: string): Promise<Schedule | null> {
    return this.service.getSchedule(scheduleId);
  }

  listSchedules(): Promise<Schedule[]> {
    return this.service.listSchedules();
  }

  updateSchedule(
    scheduleId: string,
    updates: UpdateScheduleOptions,
  ): Promise<void> {
    return this.service.updateSchedule(scheduleId, updates);
  }

  removeSchedule(scheduleId: string): Promise<void> {
    return this.service.removeSchedule(scheduleId);
  }

  recover(): Promise<RecoverReportType> {
    return this.service.recover();
  }

  /** Submits a tracked command; duplicate request keys reuse the result. */
  async command<TTask extends AnyTask>(
    executionId: string,
    task: TTask,
    input: ExtractTaskInput<TTask>,
    options?: DurableCommandOptions,
  ): Promise<ResolveTaskOutput<TTask>> {
    const active = this.current();
    let targetId = executionId;
    if (active && active.executionId !== executionId) {
      const source = await this.getStore().getExecution(executionId);
      if (source)
        targetId = (
          await followContinuedExecutionChain(this.getStore(), source)
        ).id;
    }
    if (active?.executionId === targetId)
      return durableExecutionInvariantError.throw({
        message:
          "A workflow cannot await a command targeting itself; call the task directly.",
      });
    if (!this.service.command)
      return durableExecutionInvariantError.throw({
        message: "This durable service does not support tracked commands.",
      });
    const canonical = this.runnerStore
      ? toCanonicalDefinitionFromStore(this.runnerStore, task)
      : task;
    return this.service.command(executionId, canonical, input, options);
  }

  signal<TPayload>(
    executionId: string,
    signal: IEventDefinition<TPayload>,
    payload: TPayload,
  ): Promise<void> {
    return this.service.signal(executionId, signal, payload);
  }
}
