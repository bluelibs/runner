import { IResourceMiddleware, ITaskMiddleware } from "../../defs";
import * as utils from "../../define";
import type {
  EventEmissionInterceptor,
  HookExecutionInterceptor,
} from "../event/types";
import type { EventManager } from "../EventManager";
import type { MiddlewareManager } from "../MiddlewareManager";
import type {
  ResourceMiddlewareInterceptor,
  TaskMiddlewareInterceptor,
} from "../middleware/types";
import type { TaskRunner } from "../TaskRunner";
import type {
  TaskRunnerInterceptOptions,
  TaskRunnerInterceptor,
} from "../../types/taskRunner";

function bindProperty(target: object, prop: PropertyKey, receiver: unknown) {
  const originalValue = Reflect.get(target, prop, receiver);
  if (typeof originalValue === "function") {
    return originalValue.bind(target);
  }
  return originalValue;
}

/**
 * Wraps an injected `MiddlewareManager` so interceptors registered by a
 * resource record that resource's canonical id for inspection tooling.
 */
export function makeOwnerAwareMiddlewareManager(
  value: unknown,
  canonicalOwnerResourceId: string,
): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }

  const middlewareManager = value as MiddlewareManager;
  if (
    typeof middlewareManager.interceptOwned !== "function" ||
    typeof middlewareManager.interceptMiddlewareOwned !== "function"
  ) {
    return value;
  }

  return new Proxy(middlewareManager, {
    get(target, prop, receiver) {
      if (prop === "intercept") {
        return (
          kind: "task" | "resource",
          interceptor:
            | TaskMiddlewareInterceptor
            | ResourceMiddlewareInterceptor,
        ) => {
          if (kind === "task") {
            target.interceptOwned(
              "task",
              interceptor as TaskMiddlewareInterceptor,
              canonicalOwnerResourceId,
            );
            return;
          }

          target.interceptOwned(
            "resource",
            interceptor as ResourceMiddlewareInterceptor,
            canonicalOwnerResourceId,
          );
        };
      }

      if (prop === "interceptMiddleware") {
        return (
          middleware:
            | ITaskMiddleware<any, any, any, any>
            | IResourceMiddleware<any, any, any, any>,
          interceptor:
            | TaskMiddlewareInterceptor
            | ResourceMiddlewareInterceptor,
        ) => {
          if (utils.isTaskMiddleware(middleware)) {
            target.interceptMiddlewareOwned(
              middleware,
              interceptor as TaskMiddlewareInterceptor,
              canonicalOwnerResourceId,
            );
            return;
          }

          if (utils.isResourceMiddleware(middleware)) {
            target.interceptMiddlewareOwned(
              middleware,
              interceptor as ResourceMiddlewareInterceptor,
              canonicalOwnerResourceId,
            );
          }
        };
      }

      return bindProperty(target, prop, receiver);
    },
  });
}

/**
 * Wraps an injected `TaskRunner` so global task interceptors record the
 * installing resource's canonical id.
 */
export function makeOwnerAwareTaskRunner(
  value: unknown,
  canonicalOwnerResourceId: string,
): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }

  const taskRunner = value as TaskRunner;
  if (typeof taskRunner.interceptOwned !== "function") {
    return value;
  }

  return new Proxy(taskRunner, {
    get(target, prop, receiver) {
      if (prop === "intercept") {
        return (
          interceptor: TaskRunnerInterceptor,
          options?: TaskRunnerInterceptOptions,
        ) => {
          target.interceptOwned(interceptor, options, canonicalOwnerResourceId);
        };
      }

      return bindProperty(target, prop, receiver);
    },
  });
}

/**
 * Wraps an injected `EventManager` so event and hook interceptors record the
 * installing resource's canonical id.
 */
export function makeOwnerAwareEventManager(
  value: unknown,
  canonicalOwnerResourceId: string,
): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }

  const eventManager = value as EventManager;
  if (
    typeof eventManager.interceptOwned !== "function" ||
    typeof eventManager.interceptHookOwned !== "function"
  ) {
    return value;
  }

  return new Proxy(eventManager, {
    get(target, prop, receiver) {
      if (prop === "intercept") {
        return (interceptor: EventEmissionInterceptor) => {
          target.interceptOwned(interceptor, canonicalOwnerResourceId);
        };
      }

      if (prop === "interceptHook") {
        return (interceptor: HookExecutionInterceptor) => {
          target.interceptHookOwned(interceptor, canonicalOwnerResourceId);
        };
      }

      return bindProperty(target, prop, receiver);
    },
  });
}
