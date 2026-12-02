import { replayWorkflow } from "./replay";
import type {
  DurableReplayFixture,
  DurableReplayReport,
} from "./interfaces/history";
import { CommandManager } from "./managers/CommandManager";
import type { AnyTask } from "../../../types/task";
import type {
  ExtractTaskInput,
  ResolveTaskOutput,
} from "../../../types/utilities";
import type { DurableCommandOptions } from "./interfaces/commands";
import { NoopEventBus } from "../bus/NoopEventBus";
import type {
  DurableStartAndWaitResult,
  DurableServiceConfig,
  EnsureScheduleOptions,
  ExecuteOptions,
  ExecutionDispatchOptions,
  ExecutionDispatchResult,
  IDurableService,
  ReconcileSchedulesOptions,
  ReconcileSchedulesResult,
  RecoverReportType,
  RestartExecutionOptions,
  ScheduleOptions,
  StartAndWaitOptions,
  UpdateScheduleOptions,
  WaitOptions,
} from "./interfaces/service";
import type { Schedule } from "./types";
import type { IEventDefinition } from "../../../types/event";
import type { ITask } from "../../../types/task";
import { assertWaitPollIntervalMs, createExecutionId } from "./utils";
import { HistoryCollector } from "./HistoryCollector";
import { ClusterRecovery } from "./managers/ClusterRecovery";
import { resolveTimerConfig } from "./timerConfig";
import { readExistingExecutionState } from "./durable-context/state";
import { withExecutorInputValidation } from "./taskExecutorInput";
import { reconcileSchedules } from "./managers/reconcileSchedules";

import {
  TaskRegistry,
  AuditLogger,
  WaitManager,
  ScheduleManager,
  SignalHandler,
  ExecutionManager,
  PollingManager,
  RecoveryManager,
} from "./managers";
import { durableExecutionInvariantError } from "../../../errors";
import { Logger } from "../../../models/Logger";
import type { DurableWorker } from "./DurableWorker";

export { DurableExecutionError } from "./utils";

/**
 * High-level facade for the Durable Workflows subsystem.
 *
 * `DurableService` glues together the durable backends (store/queue/event bus) and
 * the specialized managers that implement durable semantics:
 *
 * - `ExecutionManager` runs workflow attempts and injects `DurableContext`
 * - `SignalHandler` delivers external signals to waiting steps
 * - `WaitManager` waits for results (event-bus first, polling fallback)
 * - `ScheduleManager` creates/updates schedules and their timers
 * - `PollingManager` drives timers (sleep, retries, signal timeouts, schedules)
 * - `AuditLogger` emits/persists an audit trail (best-effort)
 *
 * `DurableResource` wraps this service for Runner integration and provides
 * `durable.use()` to read the per-execution `DurableContext`.
 */
export class DurableService implements IDurableService {
  private readonly config: DurableServiceConfig;
  private lifecycleState: "running" | "cooldown" | "disposing" | "disposed" =
    "running";
  private readonly commandManager: CommandManager;
  private readonly taskRegistry: TaskRegistry;
  private readonly auditLogger: AuditLogger;
  private readonly waitManager: WaitManager;
  private readonly scheduleManager: ScheduleManager;
  private readonly signalHandler: SignalHandler;
  private readonly executionManager: ExecutionManager;
  private readonly pollingManager: PollingManager;
  private readonly recoveryManager: RecoveryManager;
  private readonly logger: Logger;
  private readonly historyCollector: HistoryCollector;
  private readonly clusterRecovery: ClusterRecovery;
  private readonly cooldownHandlers: Array<() => Promise<void> | void> = [];
  private readonly stopHandlers: Array<() => Promise<void>> = [];
  private recoveryStopRegistered = false;
  private stopPromise: Promise<void> | null = null;

  /** Unique worker ID for distributed timer coordination */
  private readonly workerId: string;

  constructor(requestedConfig: DurableServiceConfig) {
    const config: DurableServiceConfig = {
      ...requestedConfig,
      taskExecutor: withExecutorInputValidation(requestedConfig.taskExecutor),
    };
    this.config = config;
    assertWaitPollIntervalMs(config.wait?.defaultPollIntervalMs);
    const baseLogger =
      config.logger ??
      new Logger({
        printThreshold: "error",
        printStrategy: "pretty",
        bufferLogs: false,
      });
    this.logger = baseLogger.with({ source: "durable.service" });
    this.workerId = config.workerId ?? createExecutionId();
    this.historyCollector = new HistoryCollector(config, this.logger);

    // Initialize task registry
    this.taskRegistry = new TaskRegistry(
      config.taskResolver,
      config.workflowKeyResolver,
      config.taskKeyResolver,
    );

    // Register initial tasks
    if (config.tasks) {
      for (const task of config.tasks) {
        this.taskRegistry.register(task);
      }
    }
    if (config.schedules) {
      for (const schedule of config.schedules) {
        if (typeof schedule.task === "string") {
          const resolved = this.taskRegistry.find(schedule.task);
          if (!resolved) {
            durableExecutionInvariantError.throw({
              message: `Cannot initialize durable schedule "${schedule.id}": task "${schedule.task}" is not registered.`,
            });
          }
          this.taskRegistry.register(resolved!);
          continue;
        }
        this.taskRegistry.register(schedule.task);
      }
    }

    // Initialize audit logger
    this.auditLogger = new AuditLogger(
      { enabled: config.audit?.enabled, emitter: config.audit?.emitter },
      config.store,
    );

    // Initialize wait manager
    this.waitManager = new WaitManager(
      config.store,
      config.eventBus,
      config.wait,
    );

    // Initialize schedule manager
    this.scheduleManager = new ScheduleManager(config.store, this.taskRegistry);

    // Initialize execution manager
    this.executionManager = new ExecutionManager(
      {
        store: config.store,
        queue: config.queue,
        eventBus: config.eventBus,
        taskExecutor: config.taskExecutor,
        contextProvider: config.contextProvider,
        logger: this.logger,
        audit: config.audit,
        determinism: config.determinism,
        execution: config.execution,
        retention: config.retention,
      },
      this.taskRegistry,
      this.auditLogger,
      this.waitManager,
    );

    this.commandManager = new CommandManager(
      config,
      this.taskRegistry,
      (id) => this.executionManager.recoverExecution(id),
      this.executionManager.cancellation,
    );
    this.executionManager.attemptRunner.commands = this.commandManager;

    // Initialize signal handler
    this.signalHandler = new SignalHandler(
      config.store,
      this.auditLogger,
      this.logger,
      config.queue,
      config.execution?.maxAttempts ?? 3,
      {
        processExecution: (id, options) =>
          this.executionManager.processExecution(id, options),
        resolveTask: (workflowKey, version) =>
          this.taskRegistry.find(workflowKey, version),
      },
    );

    // Initialize polling manager
    this.pollingManager = new PollingManager(
      this.workerId,
      resolveTimerConfig(config),
      config.store,
      config.queue,
      config.execution?.maxAttempts ?? 3,
      config.execution?.timeout,
      this.taskRegistry,
      this.auditLogger,
      this.scheduleManager,
      {
        processExecution: (id, options) =>
          this.executionManager.processExecution(id, options),
        kickoffExecution: (id) => this.executionManager.recoverExecution(id),
      },
      this.logger,
    );

    this.recoveryManager = new RecoveryManager(
      config.store,
      this.executionManager,
      this.logger,
      config.recovery,
    );
    this.clusterRecovery = new ClusterRecovery(
      config.store,
      config.recovery,
      (id) => this.executionManager.recoverExecution(id),
      (key, version) => this.taskRegistry.find(key, version) !== undefined,
      this.logger,
    );
    this.stopHandlers.push(() => this.clusterRecovery.stop());
  }

  /** @internal Starts lifecycle-owned retention maintenance. */
  startHistoryCollection(): void {
    this.historyCollector.start();
    this.clusterRecovery.start();
  }

  // ─── Public API (delegating to managers) ───────────────────────────────────

  registerTask<TInput, TResult>(
    task: ITask<TInput, Promise<TResult>, any, any, any, any>,
  ): void {
    this.taskRegistry.register(task);
  }

  findTask(
    workflowKey: string,
  ): ITask<any, Promise<any>, any, any, any, any> | undefined {
    return this.taskRegistry.find(workflowKey);
  }

  async cooldown(): Promise<void> {
    if (
      this.lifecycleState === "cooldown" ||
      this.lifecycleState === "disposing" ||
      this.lifecycleState === "disposed"
    ) {
      return;
    }

    this.lifecycleState = "cooldown";
    this.clusterRecovery.cooldown();
    await this.historyCollector.stop();
    let firstError: unknown = null;

    while (this.cooldownHandlers.length > 0) {
      const cooldown = this.cooldownHandlers.pop()!;
      try {
        await cooldown();
      } catch (error) {
        firstError ??= error;
        try {
          await this.logger.error("Durable cooldown handler failed.", {
            error,
          });
        } catch {
          // Logging must not mask shutdown.
        }
      }
    }

    try {
      await this.pollingManager.cooldown();
    } catch (error) {
      firstError ??= error;
      try {
        await this.logger.error("Durable polling cooldown failed.", { error });
      } catch {
        // Logging must not mask shutdown.
      }
    }

    if (firstError) {
      throw firstError;
    }
  }

  interruptActiveAttempts(reason?: string): void {
    this.executionManager.interruptActiveAttempts(reason);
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
  start(): void;
  start(
    task?: string | ITask<any, Promise<any>, any, any, any, any>,
    input?: unknown,
    options?: ExecuteOptions,
  ): Promise<string> | void {
    if (task === undefined) {
      this.assertCanStartBackgroundProcessing("DurableService.start()");
      this.pollingManager.start();
      this.historyCollector.start();
      this.clusterRecovery.start();
      return;
    }

    this.assertCanStartDurableExecution("DurableService.start(task)");
    return this.executionManager.start(task, input, options);
  }

  async cancelExecution(executionId: string, reason?: string): Promise<void> {
    await this.executionManager.cancelExecution(executionId, reason);
  }

  async pauseExecution(executionId: string): Promise<void> {
    await this.executionManager.pauseExecution(executionId);
  }

  async resumeExecution(executionId: string): Promise<void> {
    await this.executionManager.resumeExecution(executionId);
  }

  async restartExecution(
    executionId: string,
    options?: RestartExecutionOptions,
  ): Promise<string> {
    return await this.executionManager.restartExecution(executionId, options);
  }

  /**
   * Reads the live workflow-owned typed state for one execution.
   * Resolves `undefined` until the workflow first sets state and throws when
   * the execution does not exist. Each run owns its own record: after
   * continue-as-new the successor carries a copy while the prior run keeps
   * its frozen record, so this reads exactly the addressed execution without
   * following the chain.
   */
  async getState<T>(executionId: string): Promise<T | undefined> {
    return await readExistingExecutionState<T>(this.config.store, executionId);
  }

  /** @internal */
  async startLiveCancellationListener(): Promise<void> {
    await this.executionManager.startLiveCancellationListener();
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
  async startAndWait(
    task: string | ITask<any, Promise<any>, any, any, any, any>,
    input?: unknown,
    options?: StartAndWaitOptions,
  ): Promise<DurableStartAndWaitResult<unknown>> {
    this.assertCanStartDurableExecution("DurableService.startAndWait()");
    return this.executionManager.startAndWait(task, input, options);
  }

  wait<TResult>(executionId: string, options?: WaitOptions): Promise<TResult> {
    return this.waitManager.waitForResult(executionId, options);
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
  async schedule(
    task: string | ITask<any, Promise<any>, any, any, any, any>,
    input: unknown,
    options: ScheduleOptions,
  ): Promise<string> {
    this.assertCanStartBackgroundProcessing("DurableService.schedule()");
    return this.scheduleManager.schedule(task, input, options);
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
  async ensureSchedule(
    task: string | ITask<any, Promise<any>, any, any, any, any>,
    input: unknown,
    options: EnsureScheduleOptions & { id: string },
  ): Promise<string> {
    this.assertCanStartBackgroundProcessing("DurableService.ensureSchedule()");
    return this.scheduleManager.ensureSchedule(task, input, options);
  }

  /** Previews or applies a deployment's complete list of managed recurring schedules. */
  async reconcileSchedules(
    options: ReconcileSchedulesOptions,
  ): Promise<ReconcileSchedulesResult> {
    this.assertCanStartBackgroundProcessing(
      "DurableService.reconcileSchedules()",
    );
    return reconcileSchedules(this.config.store, this.scheduleManager, options);
  }

  async recover(): Promise<RecoverReportType> {
    this.assertCanStartBackgroundProcessing("DurableService.recover()");
    return this.recoveryManager.recover();
  }

  async stop(): Promise<void> {
    if (this.lifecycleState === "disposed") {
      return;
    }
    if (this.stopPromise) {
      return await this.stopPromise;
    }

    this.stopPromise = (async () => {
      let firstError: unknown = null;

      try {
        await this.cooldown();
      } catch (error) {
        firstError ??= error;
      }

      this.lifecycleState = "disposing";

      const runStopStep = async (
        label: string,
        fn: () => Promise<void>,
      ): Promise<void> => {
        try {
          await fn();
        } catch (error) {
          firstError ??= error;
          try {
            await this.logger.error(label, { error });
          } catch {
            // Logging must not mask shutdown.
          }
        }
      };

      while (this.stopHandlers.length > 0) {
        const stop = this.stopHandlers.pop()!;
        await runStopStep("Durable stop handler failed.", stop);
      }

      await runStopStep("Durable polling shutdown failed.", () =>
        this.pollingManager.stop(),
      );

      // Tear down live cancellation after timer-driven attempts have drained.
      await runStopStep("Durable live cancellation shutdown failed.", () =>
        this.executionManager.stopLiveCancellationListener(),
      );

      this.lifecycleState = "disposed";
      if (firstError) {
        throw firstError;
      }
    })();

    return await this.stopPromise;
  }

  /** @internal - used by Runner runtime wiring to stop embedded workers */
  registerWorker(worker: DurableWorker): void {
    this.cooldownHandlers.push(async () => {
      await worker.cooldown();
    });
    this.stopHandlers.push(async () => {
      await worker.stop();
    });
  }

  /** @internal - used by service/runtime init to auto-start background recovery */
  startRecoveryOnInit(): void {
    this.recoveryManager.startBackgroundRecovery();
    if (this.recoveryStopRegistered) return;
    this.recoveryStopRegistered = true;
    this.cooldownHandlers.push(() => {
      this.recoveryManager.cooldownBackgroundRecovery();
    });
    this.stopHandlers.push(async () => {
      await this.recoveryManager.stopBackgroundRecovery();
    });
  }

  async pauseSchedule(id: string): Promise<void> {
    await this.scheduleManager.pause(id);
  }

  async resumeSchedule(id: string): Promise<void> {
    await this.scheduleManager.resume(id);
  }

  async getSchedule(id: string): Promise<Schedule | null> {
    return this.scheduleManager.get(id);
  }

  async listSchedules(): Promise<Schedule[]> {
    return this.scheduleManager.list();
  }

  async updateSchedule(
    id: string,
    updates: UpdateScheduleOptions,
  ): Promise<void> {
    await this.scheduleManager.update(id, updates);
  }

  async removeSchedule(id: string): Promise<void> {
    await this.scheduleManager.remove(id);
  }

  /** Checks proposed workflow code against copied history using this runtime's task integration. */
  replay(
    task: AnyTask,
    fixture: DurableReplayFixture,
  ): Promise<DurableReplayReport> {
    return replayWorkflow(task, fixture, this.config);
  }

  /** Runs a declared command under the target workflow's ownership. */
  command<TTask extends AnyTask>(
    executionId: string,
    task: TTask,
    input: ExtractTaskInput<TTask>,
    options?: DurableCommandOptions,
  ): Promise<ResolveTaskOutput<TTask>> {
    this.assertCanStartDurableExecution("DurableService.command()");
    return this.commandManager.command(
      executionId,
      task,
      input,
      options,
    ) as Promise<ResolveTaskOutput<TTask>>;
  }

  async signal<TPayload>(
    executionId: string,
    signal: IEventDefinition<TPayload>,
    payload: TPayload,
  ): Promise<void> {
    this.assertCanDeliverSignal("DurableService.signal()");
    await this.signalHandler.signal(executionId, signal, payload);
  }

  // ─── Internal access for DurableWorker ─────────────────────────────────────

  /** @internal Used by operator branches after the atomic commit. */
  async kickoffExecution(executionId: string): Promise<void> {
    this.assertCanStartDurableExecution("DurableService.kickoffExecution()");
    await this.executionManager.recoverExecution(executionId);
  }

  /** @internal Runs the attempt dispatched by a durable worker. */
  async processExecution(executionId: string): Promise<void>;
  /** @internal Runs a queue delivery with lease-loss reporting. */
  async processExecution(
    executionId: string,
    options: ExecutionDispatchOptions | undefined,
  ): Promise<ExecutionDispatchResult>;
  async processExecution(
    executionId: string,
    options?: ExecutionDispatchOptions,
  ): Promise<ExecutionDispatchResult> {
    return this.executionManager.processExecution(executionId, options);
  }

  async failExecutionDeliveryExhausted(
    executionId: string,
    details: {
      messageId: string;
      attempts: number;
      maxAttempts: number;
      errorMessage: string;
    },
  ): Promise<void> {
    return this.executionManager.failExecutionDeliveryExhausted(
      executionId,
      details,
    );
  }

  getEventBus() {
    return this.config.eventBus ?? new NoopEventBus();
  }

  // ─── Test access (internal methods exposed for unit testing) ───────────────

  /** @internal - exposed for unit testing */
  get _pollingManager() {
    return this.pollingManager;
  }

  /** @internal - exposed for unit testing */
  get _executionManager() {
    return this.executionManager;
  }

  /** @internal - exposed for unit testing (delegates to pollingManager) */
  async handleTimer(timer: import("./types").Timer): Promise<void> {
    return this.pollingManager.handleTimer(timer);
  }

  private assertCanStartBackgroundProcessing(methodName: string): void {
    if (this.lifecycleState === "running") {
      return;
    }

    durableExecutionInvariantError.throw({
      message:
        `${methodName} cannot admit new durable work because this durable runtime is shutting down. ` +
        "Wait for shutdown to complete or create a fresh runtime instance.",
    });
  }

  private assertCanStartDurableExecution(methodName: string): void {
    if (this.lifecycleState === "running") {
      return;
    }

    durableExecutionInvariantError.throw({
      message:
        `${methodName} cannot admit new durable work because this durable runtime is shutting down. ` +
        "Wait for shutdown to complete or create a fresh runtime instance.",
    });
  }

  private assertCanDeliverSignal(methodName: string): void {
    if (this.lifecycleState === "running") {
      return;
    }

    durableExecutionInvariantError.throw({
      message:
        `${methodName} cannot admit new durable signals because this durable runtime is shutting down. ` +
        "Wait for shutdown to complete or create a fresh runtime instance.",
    });
  }
}

export async function initDurableService(
  config: DurableServiceConfig,
): Promise<DurableService> {
  const service = new DurableService(config);
  let storeInitialized = false;
  let queueInitialized = false;
  let eventBusInitialized = false;

  try {
    if (config.store.init) {
      await config.store.init();
      storeInitialized = true;
    }
    if (config.queue?.init) {
      await config.queue.init();
      queueInitialized = true;
    }
    if (config.eventBus?.init) {
      await config.eventBus.init();
      eventBusInitialized = true;
    }
    if (config.schedules !== undefined) {
      await service.reconcileSchedules({
        ...config.scheduleReconciliation,
        owner: config.scheduleReconciliation?.owner ?? "default",
        schedules: config.schedules,
      });
    }
    await service.startLiveCancellationListener();
    service.startHistoryCollection();
    if (config.recovery?.onStartup === true) {
      service.startRecoveryOnInit();
    }
    if (resolveTimerConfig(config).enabled !== false) {
      service.start();
    }
    return service;
  } catch (error) {
    await service.stop().catch(() => undefined);

    if (eventBusInitialized && config.eventBus?.dispose) {
      await config.eventBus.dispose().catch(() => undefined);
    }
    if (queueInitialized && config.queue?.dispose) {
      await config.queue.dispose().catch(() => undefined);
    }
    if (storeInitialized && config.store.dispose) {
      await config.store.dispose().catch(() => undefined);
    }

    throw error;
  }
}

export async function disposeDurableService(
  service: IDurableService,
  config: DurableServiceConfig,
): Promise<void> {
  await service.stop();

  let firstError: unknown = null;

  try {
    if (config.store.dispose) await config.store.dispose();
  } catch (error) {
    firstError ??= error;
  }

  try {
    if (config.queue?.dispose) await config.queue.dispose();
  } catch (error) {
    firstError ??= error;
  }

  try {
    if (config.eventBus?.dispose) await config.eventBus.dispose();
  } catch (error) {
    firstError ??= error;
  }

  if (firstError) {
    throw firstError;
  }
}
