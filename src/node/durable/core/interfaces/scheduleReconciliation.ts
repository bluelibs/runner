import type { ScheduleConfig } from "./service";

/** A workflow implementation available to workers in the planned deployment. */
export interface ScheduledWorkflowIdentity {
  /** The persisted durable workflow key. */
  workflowKey: string;
  /** The exact implementation version. Omit for an unversioned workflow. */
  workflowVersion?: number;
}

/** The desired recurring schedules for one deployment owner in a durable store namespace. */
export interface ReconcileSchedulesOptions {
  /** Stable owner name shared by successive releases of this schedule list. */
  owner: string;
  /** Complete desired list for this owner, with each input validated against its task. An empty list retires all of its schedules in apply mode. */
  schedules: readonly ScheduleConfig<any>[];
  /** All workflow implementations available to the planned fleet sharing the store namespace. */
  availableWorkflows: readonly ScheduledWorkflowIdentity[];
  /** Preview by default. Apply rejects plans with missing workflows before writing. */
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
