import type {
  IRuntimeInterceptorsSnapshot,
  IRuntimeTaskLocalInterceptorInspection,
} from "../../types/runtimeInspection";
import { deepFreeze } from "../../tools/deepFreeze";
import type { Store } from "../store/Store";

function resolveFunctionName(fn: {
  readonly name: string;
}): string | undefined {
  return fn.name.length > 0 ? fn.name : undefined;
}

/**
 * Builds detached, immutable views of runtime interceptors installed before
 * the runtime locks across MiddlewareManager, TaskRunner, Store tasks, and
 * EventManager.
 */
export class RuntimeInterceptorInspector {
  readonly #store: Store;

  public constructor(store: Store) {
    this.#store = store;
  }

  /** Returns an immutable snapshot of all active runtime interceptors. */
  public inspect(): IRuntimeInterceptorsSnapshot {
    const middlewareSnapshot = this.#store
      .getMiddlewareManager()
      .getInterceptorInspectionSnapshot();
    const eventSnapshot = this.#store
      .getEventManager()
      .getInterceptorInspectionSnapshot();

    return deepFreeze({
      globalTasks: middlewareSnapshot.globalTasks,
      globalResources: middlewareSnapshot.globalResources,
      perTask: this.inspectTaskLocalInterceptors(),
      perTaskMiddleware: middlewareSnapshot.perTaskMiddleware,
      perResourceMiddleware: middlewareSnapshot.perResourceMiddleware,
      eventEmissions: eventSnapshot.eventEmissions,
      hookExecutions: eventSnapshot.hookExecutions,
    });
  }

  private inspectTaskLocalInterceptors(): IRuntimeTaskLocalInterceptorInspection[] {
    const entries: IRuntimeTaskLocalInterceptorInspection[] = [];

    for (const [taskId, storeTask] of this.#store.tasks.entries()) {
      const interceptors = storeTask.interceptors;
      if (!interceptors || interceptors.length === 0) {
        continue;
      }

      interceptors.forEach((record, order) => {
        const ownerResourceId = record.ownerResourceId
          ? (this.#store.lookup.tryCanonicalId(record.ownerResourceId) ??
            record.ownerResourceId)
          : undefined;

        entries.push({
          taskId,
          order,
          ownerResourceId,
          name: resolveFunctionName(record.interceptor),
        });
      });
    }

    return entries.sort(
      (left, right) =>
        left.taskId.localeCompare(right.taskId) || left.order - right.order,
    );
  }
}
