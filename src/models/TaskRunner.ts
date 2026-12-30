import { TaskHealthPolicyChecker } from "./task-runner/TaskHealthPolicyChecker";
import { DependencyMapType, ITask } from "../defs";
import { EventManager } from "./EventManager";
import { Store } from "./store/Store";
import { Logger } from "./Logger";
import { MiddlewareManager } from "./MiddlewareManager";
import {
  interceptAfterLockError,
  runtimeAdmissionsPausedError,
  shutdownLockdownError,
} from "../errors";
import type {
  TaskRunnerInterceptOptions,
  TaskRunnerInterceptor,
} from "../types/taskRunner";
import type { TaskCallOptions } from "../types/utilities";
import { RuntimeCallSource, runtimeSource } from "../types/runtimeSource";
import type { LifecycleAdmissionController } from "./runtime/LifecycleAdmissionController";
import { RuntimeLifecyclePhase } from "./runtime/LifecycleAdmissionController";
import { ExecutionContextStore } from "./ExecutionContextStore";
import { raceWithAbortSignal } from "../tools/abortSignals";

type CachedTaskRunner = {
  readonly run: (input: unknown, options?: TaskCallOptions) => Promise<unknown>;
  readonly source: RuntimeCallSource;
};

const defaultTaskSource = runtimeSource.runtime("runtime-internal-taskRunner");

const defaultTaskCallOptions: TaskCallOptions = Object.freeze({
  source: defaultTaskSource,
});

/**
 * Coordinates task execution for the runtime.
 *
 * The task runner owns task admission checks, middleware composition,
 * execution-context tracking, abort-signal propagation, and health-policy
 * enforcement. It also adapts to the runtime lifecycle: before `store.lock()`,
 * tasks are recomposed on every call because resources may still register
 * interceptors during `init()`. After the store is locked, the interceptor
 * graph becomes stable, so composed runners are cached per task id for fast
 * repeated execution.
 */
export class TaskRunner {
  // Memoization store for composed middleware runners — only populated after
  // store.lock() when the middleware stack is frozen and composition is stable.
  protected readonly runnerStore = new Map<string | symbol, CachedTaskRunner>();
  private readonly healthPolicyChecker: TaskHealthPolicyChecker;

  /**
   * Creates a task runner bound to the shared runtime state.
   *
   * @param store The central runtime registry used to resolve tasks, resources,
   * and lifecycle state.
   * @param eventManager The event manager associated with the current runtime.
   * @param logger The runtime logger instance available to task execution.
   * @param executionContextStore The execution-context store used to propagate
   * nested task frames and abort signals.
   */
  constructor(
    protected readonly store: Store,
    protected readonly eventManager: EventManager,
    protected readonly logger: Logger,
    private readonly executionContextStore: ExecutionContextStore = new ExecutionContextStore(
      null,
    ),
  ) {
    // Use the same MiddlewareManager instance from the Store so that
    // any interceptors registered via resources (like debug) affect task runs.
    this.middlewareManager = this.store.getMiddlewareManager();
    this.healthPolicyChecker = new TaskHealthPolicyChecker(store);
    this.lifecycleAdmissionController =
      this.store.getLifecycleAdmissionController();
  }

  private readonly middlewareManager: MiddlewareManager;
  private readonly lifecycleAdmissionController: LifecycleAdmissionController;

  /**
   * Executes a registered task through the runtime pipeline.
   *
   * This applies lifecycle admission checks, resolves the effective abort
   * signal, enforces task health policies, runs middleware, and records the
   * execution frame for nested task tracing.
   *
   * @param task The registered task definition to execute.
   * @param input The input payload passed to the task.
   * @param options Optional call metadata such as source and abort signal.
   * @returns The task result, or `undefined` if the task resolves without a
   * value.
   */
  public async run<
    TInput,
    TOutput extends Promise<any>,
    TDeps extends DependencyMapType,
  >(
    task: ITask<TInput, TOutput, TDeps>,
    input?: TInput,
    options?: TaskCallOptions,
  ): Promise<TOutput | undefined> {
    const canCacheRunner = this.store.isLocked;
    const requestedId = task?.id;
    // Runtime API calls already pass the registered definition. Check its
    // identity before skipping resolution so aliases still use normal lookup.
    const taskId =
      canCacheRunner &&
      typeof requestedId === "string" &&
      requestedId.length > 0 &&
      this.store.tasks.getExact(requestedId)?.task === task
        ? requestedId
        : this.store.findIdByDefinition(task);
    const source = options?.source ?? defaultTaskSource;
    const signal = this.executionContextStore.resolveSignal(options?.signal);
    if (!this.lifecycleAdmissionController.canAdmitTask(source)) {
      if (
        this.lifecycleAdmissionController.getPhase() ===
        RuntimeLifecyclePhase.Paused
      ) {
        runtimeAdmissionsPausedError.throw();
      }
      shutdownLockdownError.throw();
    }

    // Middleware chain caching is lock-gated: during init(), resources may still
    // call taskRunner.intercept() — so the middleware stack is mutable and caching
    // a composed runner would silently freeze a partial chain. After store.lock(),
    // no new interceptors can be added, making the composition stable and safe to
    // memoize. This is lazy — we only compose on first post-lock call per task.
    let cached = canCacheRunner ? this.runnerStore.get(taskId) : undefined;
    if (!cached) {
      cached = {
        run: this.createRunnerWithMiddleware<TInput, TOutput, TDeps>(
          task,
        ) as CachedTaskRunner["run"],
        source: runtimeSource.task(taskId),
      };
      if (canCacheRunner) {
        this.runnerStore.set(taskId, cached);
      }
    }
    const runner = cached.run as (
      input: TInput,
      options?: TaskCallOptions,
    ) => Promise<TOutput>;
    const executionSource = cached.source;

    const executeTask = async () => {
      const healthPolicyCheck = this.healthPolicyChecker.assertHealthy(
        task,
        taskId,
      );
      if (healthPolicyCheck) {
        await healthPolicyCheck;
      }
      const runnerOptions = this.createRunnerOptions(options, signal, source);
      const taskPromise = runner(input as TInput, runnerOptions);
      return signal ? raceWithAbortSignal(taskPromise, signal) : taskPromise;
    };
    return this.lifecycleAdmissionController.trackTaskExecution(
      executionSource,
      () =>
        this.executionContextStore.runInFrame(
          "task",
          taskId,
          executionSource,
          executeTask,
          signal,
        ),
    );
  }

  /**
   * Registers a global interceptor around task execution.
   *
   * Interceptors wrap the composed task middleware chain from the outside and
   * may optionally be limited to matching task definitions via `options.when`.
   * This must be called before `store.lock()`, while the runtime is still
   * building its middleware graph.
   *
   * @param interceptor The interceptor to apply around matching task runs.
   * @param options Optional filtering rules for when the interceptor should
   * execute.
   */
  public intercept(
    interceptor: TaskRunnerInterceptor,
    options?: TaskRunnerInterceptOptions,
  ): void {
    this.interceptOwned(interceptor, options);
  }

  /**
   * @internal
   * Same behavior as `intercept()`, while recording the installing resource id
   * for runtime inspection.
   */
  public interceptOwned(
    interceptor: TaskRunnerInterceptor,
    options?: TaskRunnerInterceptOptions,
    ownerResourceId?: string,
  ): void {
    if (this.store.isLocked) {
      interceptAfterLockError.throw({});
    }

    const conditionalInterceptor: TaskRunnerInterceptor = async (
      next,
      input,
    ) => {
      if (options?.when) {
        const taskDefinition = input.task.definition;
        const canonicalTaskDefinition =
          this.store.resolveRegisteredDefinition(taskDefinition);
        if (!options.when(canonicalTaskDefinition as typeof taskDefinition)) {
          return next(input);
        }
      }

      return interceptor(next, input);
    };

    this.middlewareManager.interceptOwned(
      "task",
      conditionalInterceptor,
      ownerResourceId,
      {
        source: "taskRunner",
        filtered: Boolean(options?.when),
        name: interceptor.name,
      },
    );
  }

  /**
   * Composes the executable middleware pipeline for a task definition.
   *
   * @param task The task whose middleware chain should be composed.
   * @returns The composed runner function for the task.
   */
  protected createRunnerWithMiddleware<
    TInput,
    TOutput extends Promise<any>,
    TDeps extends DependencyMapType,
  >(task: ITask<TInput, TOutput, TDeps>) {
    return this.middlewareManager.composeTaskRunner(task);
  }

  private createRunnerOptions(
    options: TaskCallOptions | undefined,
    signal: AbortSignal | undefined,
    source: RuntimeCallSource,
  ): TaskCallOptions {
    if (options) {
      return {
        ...options,
        signal,
        source,
      };
    }

    if (signal) {
      return {
        signal,
        source,
      };
    }

    return defaultTaskCallOptions;
  }
}
