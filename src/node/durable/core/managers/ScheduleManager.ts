import type { IDurableStore } from "../interfaces/store";
import {
  getDurableWorkflowPriority,
  getDurableWorkflowVersion,
} from "../../tags/durableWorkflow.tag";
import type {
  EnsureScheduleOptions,
  ScheduleConfig,
  ScheduleOptions,
  UpdateScheduleOptions,
} from "../interfaces/service";
import {
  ScheduleStatus,
  ScheduleType,
  TimerStatus,
  TimerType,
  type Schedule,
  type Timer,
} from "../types";
import { assertExecutionPriority, createExecutionId } from "../utils";
import { withScheduleLock } from "./scheduleLock";
import {
  assertScheduleOwner,
  createManagedTimerId,
  matchesScheduleOccurrence,
  updateSchedule,
  reschedule,
  computeNextRun,
  saveScheduleWithTimer,
} from "./scheduleRecord";
import type { TaskRegistry } from "./TaskRegistry";
import type { ITask } from "../../../../types/task";
import { ValidationHelper } from "../../../../models/middleware/ValidationHelper";
import {
  durableExecutionInvariantError,
  durableScheduleConfigError,
} from "../../../../errors";

type ScheduleTarget = Pick<Schedule, "workflowKey" | "workflowVersion">;
type ScheduleTask = ITask<any, Promise<any>, any, any, any, any>;

export interface PreparedManagedSchedule {
  task: ScheduleTask;
  schedule: Schedule;
}

function assertScheduleTarget(
  existing: Schedule | null,
  target: ScheduleTarget,
) {
  if (
    existing &&
    (existing.workflowKey !== target.workflowKey ||
      existing.workflowVersion !== target.workflowVersion)
  ) {
    durableScheduleConfigError.throw({
      message: `Schedule '${existing.id}' already exists for workflow '${existing.workflowKey}', cannot rebind to '${target.workflowKey}'`,
    });
  }
}

/**
 * Creates and maintains durable schedules.
 *
 * A schedule is persisted in the store and translated into durable timers that
 * `PollingManager` will later process to kick off executions. This keeps scheduling
 * crash-safe and horizontally scalable: schedules aren't owned by in-memory timers.
 */
export class ScheduleManager {
  constructor(
    private readonly store: IDurableStore,
    private readonly taskRegistry: TaskRegistry,
  ) {}

  async ensureSchedule(
    taskRef: string | ITask<any, Promise<any>, any, any, any, any>,
    input: unknown,
    options: EnsureScheduleOptions & { id: string },
  ): Promise<string> {
    if (!options.cron && options.interval === undefined) {
      durableScheduleConfigError.throw({
        message: "ensureSchedule() requires cron or interval",
      });
    }

    const task = this.resolveTaskReference(taskRef, "ensureSchedule");
    this.taskRegistry.register(task);

    // Fail fast on invalid input before anything is persisted.
    ValidationHelper.validateInput(input, task.inputSchema, task.id, "Task");

    const scheduleId = options.id;

    return this.withLock(scheduleId, async () => {
      const existing = await this.store.getSchedule(scheduleId);
      const target = this.getScheduleTarget(task);
      assertScheduleOwner(existing);
      assertScheduleTarget(existing, target);
      await reschedule(
        this.store,
        this.makeSchedule(
          scheduleId,
          target,
          input,
          options,
          existing,
          getDurableWorkflowPriority(task),
        ),
      );
      return scheduleId;
    });
  }

  async schedule(
    taskRef: string | ITask<any, Promise<any>, any, any, any, any>,
    input: unknown,
    options: ScheduleOptions,
  ): Promise<string> {
    const task = this.resolveTaskReference(taskRef, "schedule");
    this.taskRegistry.register(task);

    // Fail fast on invalid input before anything is persisted.
    ValidationHelper.validateInput(input, task.inputSchema, task.id, "Task");

    const id = options.id ?? createExecutionId();
    const target = this.getScheduleTarget(task);

    if (options.cron || options.interval !== undefined) {
      await this.withLock(id, async () => {
        assertScheduleOwner(await this.store.getSchedule(id));
        await reschedule(
          this.store,
          this.makeSchedule(
            id,
            target,
            input,
            options,
            undefined,
            getDurableWorkflowPriority(task),
          ),
        );
      });
      return id;
    }

    const delay = options.delay ?? 0;
    assertExecutionPriority(options.priority);
    const priority = options.priority ?? getDurableWorkflowPriority(task);
    const fireAt =
      options.at ??
      new Date((this.store.getWorkflowTime?.() ?? Date.now()) + delay);

    await this.store.createTimer({
      id: `once:${id}`,
      ...target,
      input,
      type: TimerType.Scheduled,
      fireAt,
      status: TimerStatus.Pending,
      ...(priority === undefined ? {} : { priority }),
    });

    return id;
  }

  private getScheduleTarget(
    task: ITask<any, Promise<any>, any, any, any, any>,
  ): ScheduleTarget {
    const workflowVersion = getDurableWorkflowVersion(task);
    return {
      workflowKey: this.taskRegistry.getWorkflowKey(task),
      ...(workflowVersion === undefined ? {} : { workflowVersion }),
    };
  }

  private makeSchedule(
    id: string,
    target: ScheduleTarget,
    input: unknown,
    options: EnsureScheduleOptions,
    existing?: Schedule | null,
    defaultPriority?: number,
  ): Schedule {
    assertExecutionPriority(options.priority);
    const priority = options.priority ?? existing?.priority ?? defaultPriority;
    const updatedAt = new Date(this.store.getWorkflowTime?.() ?? Date.now());
    return {
      ...existing,
      ...target,
      id,
      input,
      ...(priority === undefined ? {} : { priority }),
      type: options.cron ? ScheduleType.Cron : ScheduleType.Interval,
      pattern: options.cron ?? String(options.interval),
      timezone: options.cron ? options.timezone : undefined,
      status: ScheduleStatus.Active,
      createdAt: existing?.createdAt ?? updatedAt,
      updatedAt,
    };
  }

  prepareManagedSchedule(
    config: ScheduleConfig<any>,
    owner: string,
  ): PreparedManagedSchedule {
    const task = this.resolveTaskReference(config.task, "reconcileSchedules");
    ValidationHelper.validateInput(
      config.input,
      task.inputSchema,
      task.id,
      "Task",
    );
    const schedule = {
      ...this.makeSchedule(
        config.id,
        this.getScheduleTarget(task),
        config.input,
        config,
        undefined,
        getDurableWorkflowPriority(task),
      ),
      owner,
    };
    computeNextRun(this.store, schedule);
    return { task, schedule };
  }

  async ensureManagedSchedule({
    task,
    schedule,
  }: PreparedManagedSchedule): Promise<void> {
    await this.withLock(schedule.id, async () => {
      const existing = await this.store.getSchedule(schedule.id);
      assertScheduleOwner(existing, schedule.owner);
      this.taskRegistry.register(task);

      const desired: Schedule = {
        ...schedule,
        createdAt: existing?.createdAt ?? schedule.createdAt,
        lastRun: existing?.lastRun,
      };

      if (
        existing?.timerId &&
        existing.nextRun &&
        existing.status === ScheduleStatus.Active &&
        existing.workflowKey === desired.workflowKey &&
        existing.workflowVersion === desired.workflowVersion &&
        (existing.priority ?? 0) === (desired.priority ?? 0) &&
        existing.type === schedule.type &&
        existing.pattern === schedule.pattern &&
        existing.timezone === schedule.timezone
      ) {
        await saveScheduleWithTimer(this.store, {
          ...desired,
          nextRun: existing.nextRun,
          timerId: existing.timerId,
        });
        return;
      }

      await reschedule(this.store, {
        ...desired,
        timerId: createManagedTimerId(),
      });
    });
  }

  async removeManagedSchedule(id: string, owner: string): Promise<void> {
    await this.withLock(id, async () => {
      const existing = await this.store.getSchedule(id);
      assertScheduleOwner(existing, owner);
      await this.store.deleteSchedule(id);
    });
  }

  async rearmAfterTimer(
    timer: Timer,
    scheduleId: string,
    assertClaim: () => void,
  ): Promise<boolean> {
    const rearmed = await this.withCurrentOccurrence(
      timer,
      scheduleId,
      assertClaim,
      async (current) => {
        await reschedule(this.store, current, {
          lastRunAt: new Date(this.store.getWorkflowTime?.() ?? Date.now()),
        });
        return true;
      },
      "rearm",
    );
    return rearmed === true;
  }

  async withCurrentOccurrence<T>(
    timer: Timer,
    scheduleId: string,
    assertClaim: () => void,
    action: (schedule: Schedule) => Promise<T>,
    phase: "admit" | "rearm" = "admit",
  ): Promise<T | undefined> {
    return this.withLock(scheduleId, async () => {
      const current = await this.store.getSchedule(scheduleId);
      assertClaim();
      if (
        current?.status === ScheduleStatus.Active &&
        matchesScheduleOccurrence(current, timer, phase)
      ) {
        return action(current);
      }
    });
  }

  private withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return withScheduleLock(this.store, `schedule:${id}`, fn);
  }

  async pause(id: string): Promise<void> {
    await this.withLock(id, () =>
      this.store.updateSchedule(id, { status: ScheduleStatus.Paused }),
    );
  }

  async resume(id: string): Promise<void> {
    await this.withLock(id, async () => {
      const schedule = await this.store.getSchedule(id);
      if (!schedule) return;
      if (schedule.status === ScheduleStatus.Active) return;

      await reschedule(this.store, {
        ...schedule,
        ...(schedule.owner === undefined
          ? {}
          : { timerId: createManagedTimerId() }),
        status: ScheduleStatus.Active,
        updatedAt: new Date(this.store.getWorkflowTime?.() ?? Date.now()),
      });
    });
  }

  async get(id: string): Promise<Schedule | null> {
    return this.store.getSchedule(id);
  }

  async list(): Promise<Schedule[]> {
    return this.store.listSchedules();
  }

  async update(id: string, updates: UpdateScheduleOptions): Promise<void> {
    await this.withLock(id, () => updateSchedule(this.store, id, updates));
  }

  async remove(id: string): Promise<void> {
    await this.withLock(id, () => this.store.deleteSchedule(id));
  }

  private resolveTaskReference(
    taskRef: string | ITask<any, Promise<any>, any, any, any, any>,
    apiMethod: string,
  ): ITask<any, Promise<any>, any, any, any, any> {
    if (typeof taskRef !== "string") {
      return taskRef;
    }

    const resolved = this.taskRegistry.resolve(taskRef);
    if (!resolved) {
      durableExecutionInvariantError.throw({
        message: `DurableService.${apiMethod}() could not resolve task id "${taskRef}". Ensure the task is registered in the runtime store.`,
      });
    }
    return resolved!;
  }
}
