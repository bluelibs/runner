import {
  durableExecutionInvariantError,
  durableScheduleConfigError,
} from "../../../../errors";
import {
  ScheduleStatus,
  ScheduleType,
  TimerStatus,
  TimerType,
  type Schedule,
  type Timer,
} from "../types";
import type { IDurableStore } from "../interfaces/store";
import type { UpdateScheduleOptions } from "../interfaces/service";
import { CronParser } from "../CronParser";
import { assertExecutionPriority, createExecutionId } from "../utils";

const managedTimerPrefix = "managed-sched:";

export function assertScheduleOwner(schedule: Schedule | null, owner?: string) {
  if (schedule && schedule.owner !== owner) {
    durableScheduleConfigError.throw({
      message: `Schedule '${schedule.id}' already exists under ${schedule.owner === undefined ? "manual management" : `owner '${schedule.owner}'`}.`,
    });
  }
}

export function createManagedTimerId(): string {
  return `${managedTimerPrefix}${createExecutionId()}`;
}

export function matchesScheduleOccurrence(
  schedule: Schedule,
  timer: Timer,
  phase: "admit" | "rearm",
): boolean {
  if (schedule.timerId === undefined) {
    if (timer.id.startsWith(managedTimerPrefix)) return false;
    // Legacy edits keep the same timer id, including edits made during dispatch.
    if (phase === "rearm") return true;
  } else if (schedule.timerId !== timer.id) {
    return false;
  }
  return (
    schedule.nextRun === undefined ||
    schedule.nextRun.getTime() === timer.fireAt.getTime()
  );
}

export function computeNextRun(
  store: IDurableStore,
  schedule: Schedule,
  anchorMs?: number,
): Date {
  if (schedule.type === ScheduleType.Cron) {
    return CronParser.getNextRun(
      schedule.pattern,
      new Date(store.getWorkflowTime?.() ?? Date.now()),
      schedule.timezone,
    );
  }

  const intervalMs = Number(schedule.pattern);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    durableScheduleConfigError.throw({
      message: `Schedule '${schedule.id}' has invalid interval '${schedule.pattern}'`,
    });
  }

  const nowMs = store.getWorkflowTime?.() ?? Date.now();
  const resolvedAnchorMs =
    anchorMs ??
    schedule.nextRun?.getTime() ??
    schedule.lastRun?.getTime() ??
    schedule.createdAt.getTime();
  const firstCandidateMs = resolvedAnchorMs + intervalMs;
  if (firstCandidateMs > nowMs) {
    return new Date(firstCandidateMs);
  }

  const intervalsBehind =
    Math.floor((nowMs - resolvedAnchorMs) / intervalMs) + 1;
  return new Date(resolvedAnchorMs + intervalsBehind * intervalMs);
}

export async function saveScheduleWithTimer(
  store: IDurableStore,
  schedule: Schedule,
): Promise<void> {
  const nextRun = schedule.nextRun;
  if (!nextRun) {
    return durableExecutionInvariantError.throw({
      message: `Schedule '${schedule.id}' must have nextRun before arming its timer.`,
    });
  }

  await store.saveScheduleWithTimer(schedule, {
    id: schedule.timerId ?? `sched:${schedule.id}`,
    scheduleId: schedule.id,
    workflowKey: schedule.workflowKey,
    ...(schedule.workflowVersion === undefined
      ? {}
      : { workflowVersion: schedule.workflowVersion }),
    input: schedule.input,
    ...(schedule.priority === undefined ? {} : { priority: schedule.priority }),
    type: TimerType.Scheduled,
    fireAt: nextRun,
    status: TimerStatus.Pending,
  });
}

function resolveUpdatedCadence(
  existing: Schedule,
  updates: UpdateScheduleOptions,
): Pick<Schedule, "type" | "pattern" | "timezone"> {
  if (updates.cron !== undefined) {
    return {
      type: ScheduleType.Cron,
      pattern: updates.cron,
      timezone: updates.timezone,
    };
  }

  if (updates.interval !== undefined) {
    return {
      type: ScheduleType.Interval,
      pattern: String(updates.interval),
      timezone: undefined,
    };
  }

  return {
    type: existing.type,
    pattern: existing.pattern,
    timezone:
      existing.type === ScheduleType.Cron ? existing.timezone : undefined,
  };
}

function assertValidScheduleUpdate(
  updates: UpdateScheduleOptions,
  hasTimezoneUpdate: boolean,
): void {
  if (updates.cron !== undefined && updates.interval !== undefined) {
    durableScheduleConfigError.throw({
      message: "updateSchedule() accepts cron or interval, not both",
    });
  }

  if (!hasTimezoneUpdate) return;

  if (updates.cron === undefined) {
    durableScheduleConfigError.throw({
      message:
        "updateSchedule() cannot set timezone without cron. Timezone is only supported for cron schedules.",
    });
  }
}

export async function reschedule(
  store: IDurableStore,
  schedule: Schedule,
  options?: { lastRunAt?: Date; nextRunAnchorMs?: number },
): Promise<void> {
  const nextRun = computeNextRun(store, schedule, options?.nextRunAnchorMs);
  await saveScheduleWithTimer(store, {
    ...schedule,
    lastRun: options?.lastRunAt ?? schedule.lastRun,
    nextRun,
    updatedAt: new Date(store.getWorkflowTime?.() ?? Date.now()),
  });
}

export async function updateSchedule(
  store: IDurableStore,
  id: string,
  updates: UpdateScheduleOptions,
): Promise<void> {
  const existing = await store.getSchedule(id);
  if (!existing) return;
  const hasInputUpdate = Object.prototype.hasOwnProperty.call(updates, "input");
  const hasTimezoneUpdate = Object.prototype.hasOwnProperty.call(
    updates,
    "timezone",
  );
  const hasPriorityUpdate = Object.prototype.hasOwnProperty.call(
    updates,
    "priority",
  );
  if (hasPriorityUpdate) {
    assertExecutionPriority(updates.priority);
  }
  assertValidScheduleUpdate(updates, hasTimezoneUpdate);

  const { type, pattern, timezone } = resolveUpdatedCadence(existing, updates);
  const input = hasInputUpdate ? updates.input : existing.input;
  const priority = hasPriorityUpdate
    ? (updates.priority ?? 0)
    : existing.priority;
  const priorityFields = priority === undefined ? {} : { priority };
  const updatedAt = new Date(store.getWorkflowTime?.() ?? Date.now());
  const cadenceChanged =
    type !== existing.type ||
    pattern !== existing.pattern ||
    timezone !== existing.timezone;
  const updatedSchedule: Schedule = {
    ...existing,
    type,
    pattern,
    timezone,
    input,
    ...priorityFields,
    updatedAt,
  };

  // Fail fast before persisting an invalid cadence update.
  const updatedIntervalAnchorMs =
    cadenceChanged && type === ScheduleType.Interval
      ? (existing.lastRun?.getTime() ?? updatedAt.getTime())
      : undefined;

  if (cadenceChanged) {
    computeNextRun(store, updatedSchedule, updatedIntervalAnchorMs);
  }

  if (existing.status !== ScheduleStatus.Active) {
    await store.updateSchedule(id, {
      type,
      pattern,
      timezone,
      input,
      ...priorityFields,
      updatedAt,
    });
    return;
  }

  if (cadenceChanged) {
    await reschedule(
      store,
      {
        ...updatedSchedule,
        ...(existing.owner === undefined
          ? {}
          : { timerId: createManagedTimerId() }),
      },
      {
        nextRunAnchorMs: updatedIntervalAnchorMs,
      },
    );
    return;
  }

  if (existing.nextRun) {
    await saveScheduleWithTimer(store, {
      ...updatedSchedule,
      nextRun: existing.nextRun,
    });
    return;
  }

  await store.updateSchedule(id, {
    type,
    pattern,
    timezone,
    input,
    ...priorityFields,
    updatedAt,
  });
}
