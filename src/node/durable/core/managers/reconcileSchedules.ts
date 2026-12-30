import { durableScheduleConfigError } from "../../../../errors";
import { check, Match } from "../../../../tools/check";
import type { IDurableStore } from "../interfaces/store";
import type {
  ReconcileSchedulesOptions,
  ReconcileSchedulesResult,
  ScheduledWorkflowIdentity,
} from "../interfaces/scheduleReconciliation";
import { ScheduleStatus } from "../types";
import type { ScheduleManager } from "./ScheduleManager";
import { assertScheduleOwner } from "./scheduleRecord";
import { withScheduleLock } from "./scheduleLock";

export async function reconcileSchedules(
  store: IDurableStore,
  manager: ScheduleManager,
  options: ReconcileSchedulesOptions,
): Promise<ReconcileSchedulesResult> {
  check(options.owner, Match.NonEmptyString);
  check(options.mode, Match.Optional(Match.OneOf("preview", "apply")));
  check(options.prune, Match.Optional(Boolean));
  const desired = prepareDesiredSchedules(manager, options);
  const available =
    options.availableWorkflows &&
    new Set(options.availableWorkflows.map(workflowIdentity));
  const apply = options.mode !== "preview";

  const planAndApply = async (): Promise<ReconcileSchedulesResult> => {
    const stored = await store.listSchedules();
    const storedById = new Map(
      stored.map((schedule) => [schedule.id, schedule]),
    );
    const removeScheduleIds = stored
      .filter(
        (schedule) =>
          options.prune !== false &&
          schedule.owner === options.owner &&
          !desired.has(schedule.id),
      )
      .map((schedule) => schedule.id)
      .sort();
    const removals = new Set(removeScheduleIds);
    const kept = stored.filter(
      (schedule) =>
        schedule.status === ScheduleStatus.Active &&
        !removals.has(schedule.id) &&
        !desired.has(schedule.id),
    );

    for (const { schedule } of desired.values()) {
      const existing = storedById.get(schedule.id) ?? null;
      assertScheduleOwner(existing, options.owner);
      kept.push(schedule);
    }

    const missingWorkflows = kept
      .filter(
        (schedule) =>
          available !== undefined && !available.has(workflowIdentity(schedule)),
      )
      .map(({ id, workflowKey, workflowVersion }) => ({
        scheduleId: id,
        workflowKey,
        ...(workflowVersion === undefined ? {} : { workflowVersion }),
      }))
      .sort((left, right) => left.scheduleId.localeCompare(right.scheduleId));
    const result = {
      upsertScheduleIds: [...desired.keys()],
      removeScheduleIds,
      missingWorkflows,
    };

    if (apply) {
      if (missingWorkflows.length > 0) {
        const affected = missingWorkflows.map(
          ({ scheduleId, workflowKey, workflowVersion }) =>
            `'${scheduleId}' targets '${workflowKey}' (${workflowVersion === undefined ? "unversioned" : `version ${workflowVersion}`})`,
        );
        durableScheduleConfigError.throw({
          message: `Active schedules are missing workflows in the deployment: ${affected.join(", ")}.`,
        });
      }

      for (const schedule of desired.values()) {
        await manager.ensureManagedSchedule(schedule);
      }
      for (const id of removeScheduleIds) {
        await manager.removeManagedSchedule(id, options.owner);
      }
    }

    return result;
  };

  if (!apply) return planAndApply();

  if (!store.acquireLock || !store.releaseLock) {
    return durableScheduleConfigError.throw({
      message:
        "Applying schedule reconciliation requires a durable store with locking support.",
    });
  }
  return withScheduleLock(
    store,
    `schedule-owner:${options.owner}`,
    planAndApply,
  );
}

function prepareDesiredSchedules(
  manager: ScheduleManager,
  options: ReconcileSchedulesOptions,
) {
  const desired = new Map<
    string,
    ReturnType<ScheduleManager["prepareManagedSchedule"]>
  >();
  for (const config of options.schedules) {
    check(config.id, Match.NonEmptyString);
    if (desired.has(config.id)) {
      durableScheduleConfigError.throw({
        message: `Schedule '${config.id}' is declared more than once for owner '${options.owner}'.`,
      });
    }
    if (config.cron === undefined) {
      check(config.interval, Number);
    } else {
      check(config.cron, Match.NonEmptyString);
      check(config.interval, undefined);
    }
    desired.set(
      config.id,
      manager.prepareManagedSchedule(config, options.owner),
    );
  }
  return desired;
}

function workflowIdentity({
  workflowKey,
  workflowVersion,
}: ScheduledWorkflowIdentity): string {
  check(workflowKey, Match.NonEmptyString);
  check(workflowVersion, Match.Optional(Match.PositiveInteger));
  return JSON.stringify([workflowKey, workflowVersion]);
}
