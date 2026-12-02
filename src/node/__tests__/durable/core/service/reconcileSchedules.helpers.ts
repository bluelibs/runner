import { AsyncLocalStorage } from "node:async_hooks";
import { r, tags } from "../../../..";
import { DurableResource } from "../../../../durable/core/DurableResource";
import { DurableService } from "../../../../durable/core/DurableService";
import type { ReconcileSchedulesOptions } from "../../../../durable/core/interfaces/service";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import { createTaskExecutor } from "../../helpers/DurableService.unit.helpers";

export const workflow = r
  .task("reports")
  .tags([tags.durableWorkflow.with({ key: "reports", version: 1 })])
  .run(async (name: string) => name)
  .build();
export const legacy = r
  .task("legacy")
  .run(async () => "done")
  .build();
export const desired = {
  id: "daily",
  task: workflow,
  input: "daily",
  interval: 60_000,
};
const availableWorkflows = [
  { workflowKey: "reports", workflowVersion: 1 },
  { workflowKey: "legacy" },
];

export function manifest(
  overrides: Partial<ReconcileSchedulesOptions> = {},
): ReconcileSchedulesOptions {
  return {
    owner: "reporting",
    schedules: [desired],
    availableWorkflows,
    ...overrides,
  };
}

export function setup(store = new MemoryStore()) {
  const service = new DurableService({
    store,
    tasks: [workflow, legacy],
    taskExecutor: createTaskExecutor({ [workflow.id]: async (name) => name }),
  });
  return {
    store,
    service,
    durable: new DurableResource(service, new AsyncLocalStorage()),
  };
}
