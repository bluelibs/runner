import type { ScheduleConfig } from "./service";

/** A workflow implementation available to workers in the planned deployment. */
export interface ScheduledWorkflowIdentity {
  /** The persisted durable workflow key. */
  workflowKey: string;
  /** The exact implementation version. Omit for an unversioned workflow. */
  workflowVersion?: number;
}

/** Controls how a resource reconciles its declared recurring schedules at startup. */
export interface ScheduleReconciliationConfig {
  /** Stable owner within the store namespace. Defaults to `"default"` for startup reconciliation. */
  owner?: string;
  /** Whether omitted schedules owned by this deployment are retired. Defaults to true. */
  prune?: boolean;
  /** Complete workflow inventory of the planned fleet. When supplied, validates every surviving active recurring schedule in the namespace. */
  availableWorkflows?: readonly ScheduledWorkflowIdentity[];
}

/** The desired recurring schedules for one deployment owner in a durable store namespace. */
export interface ReconcileSchedulesOptions extends ScheduleReconciliationConfig {
  /** Stable owner name shared by successive releases of this schedule list. */
  owner: string;
  /** Complete desired list. An empty list retires the owner's schedules when pruning is enabled. */
  schedules: readonly ScheduleConfig<any>[];
  /** Applies by default. Use `"preview"` for a read-only plan. */
  mode?: "preview" | "apply";
}

/** An active schedule that would have no worker able to run its workflow. */
export interface ScheduleMissingWorkflow extends ScheduledWorkflowIdentity {
  /** Persisted id of the affected schedule. */
  scheduleId: string;
}

/** Proposed operations in preview mode, or completed operations in apply mode. */
export interface ReconcileSchedulesResult {
  /** Ids to ensure from the desired list. */
  upsertScheduleIds: string[];
  /** Ids owned by the deployment that are absent from its desired list. */
  removeScheduleIds: string[];
  /** Active schedules in the resulting namespace whose exact workflow is missing. */
  missingWorkflows: ScheduleMissingWorkflow[];
}
