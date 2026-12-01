import { getDurableWorkflowConcurrency } from "../../tags/durableWorkflow.tag";
import type { AnyTask } from "../../../../types/task";
import type { IDurableStore } from "../interfaces/store";
import { nextWorkflowAdmissionRetry } from "../workflowAdmissionBackoff";
import type { ExecutionLockState } from "./ExecutionManager.locking";
import { StoreAdmissionController } from "./StoreAdmissionController";
import type { StoreAdmission } from "./StoreAdmissionController";

export type WorkflowAdmission = StoreAdmission & {
  /** Retry metadata present only when numeric concurrency parks the execution. */
  workflowAdmissionRetry?: number;
};

/** Coordinates workflow-level admission through distributed store locks. */
export class WorkflowAdmissionController {
  private readonly admission: StoreAdmissionController;

  constructor(store: IDurableStore) {
    this.admission = new StoreAdmissionController(store, "workflow");
  }

  async tryAdmit(params: {
    task: AnyTask;
    workflowKey: string;
    executionLockState: ExecutionLockState;
    workflowAdmissionRetry?: number;
  }): Promise<WorkflowAdmission> {
    const policy = getDurableWorkflowConcurrency(params.task);
    const admission = await this.admission.tryAdmit({
      policy,
      key: params.workflowKey,
      executionLockState: params.executionLockState,
    });
    if (admission.kind === "deferred" && typeof policy === "number") {
      return {
        kind: "deferred",
        ...nextWorkflowAdmissionRetry(
          admission.retryAfterMs,
          params.workflowAdmissionRetry,
        ),
      };
    }
    return admission;
  }

  async defer(
    executionId: string,
    retryAfterMs: number,
    workflowAdmissionRetry?: number,
  ): Promise<void> {
    await this.admission.defer(
      executionId,
      retryAfterMs,
      workflowAdmissionRetry,
    );
  }
}
