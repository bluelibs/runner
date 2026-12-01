import { sharedConcurrencyKey } from "../resilience/concurrencyKey";
import {
  getMiddlewareApplicationIdentity,
  requireMiddlewareApplicationIdentity,
} from "../../models/middleware/applicationIdentity";
import {
  assertConcurrencyConfig,
  concurrencyConfigPattern,
  resolveConcurrencyKey,
  type ConcurrencyMiddlewareConfig,
} from "./concurrency/config";
import { withMemoryPermit } from "./concurrency/memory";
import {
  middlewareConcurrencyQueueFullError,
  middlewareConcurrencyWaitTimeoutError,
} from "./concurrency/errors";
import { resilienceResource } from "../resilience/resource";
import {
  getOrCreateTaskAbortController,
  getTaskAbortSignalLink,
} from "../../models/runtime/taskCancellation";
import { defineResource } from "../../definers/defineResource";
import { defineTaskMiddleware } from "../../definers/defineTaskMiddleware";
import { Semaphore } from "../../models/Semaphore";
import { middlewareConcurrencyConflictError } from "../../errors";
import { IDENTITY_SCOPE_SEPARATOR } from "../../async-contexts/identity.constants";
import { getIdentityNamespace } from "./identityScope.shared";
import { globalTags } from "../globalTags";
import { identityContextResource } from "../resources/identityContext.resource";

export type { ConcurrencyMiddlewareConfig } from "./concurrency/config";
export type { ConcurrencyWaitOptions } from "./concurrency/wait";

type KeyedSemaphore = {
  /** Runtime-owned semaphore shared by callers of this pool. */
  semaphore: Semaphore;
  /** Configured permit count, used to enforce compatible declarations. */
  limit: number;
  /** Whether the pool has only been used with a dynamically resolved key. */
  evictWhenIdle?: boolean;
};

export interface ConcurrencyState {
  semaphoresByConfig: WeakMap<
    ConcurrencyMiddlewareConfig,
    Map<string, Semaphore>
  >;
  semaphoresByKey: Map<string, KeyedSemaphore>;
  semaphores: Set<Semaphore>;
}

export const concurrencyResource = defineResource({
  id: "concurrency",
  meta: {
    title: "Concurrency State",
    description:
      "Tracks shared semaphores for the built-in concurrency middleware, including keyed and identity-scoped partitions.",
  },
  dependencies: { resilience: resilienceResource.optional() },
  init: async (_config, { resilience }) => ({
    resilience,
    semaphoresByConfig: new WeakMap<
      ConcurrencyMiddlewareConfig,
      Map<string, Semaphore>
    >(),
    semaphoresByKey: new Map<string, KeyedSemaphore>(),
    semaphores: new Set<Semaphore>(),
  }),
  dispose: async (state) => {
    for (const semaphore of state.semaphores) {
      semaphore.dispose();
    }
    state.semaphores.clear();
    state.semaphoresByKey.clear();
  },
});

/**
 * Middleware that limits concurrency of task executions using a Semaphore.
 */
export const concurrencyTaskMiddleware = defineTaskMiddleware({
  id: "concurrency",
  tags: [globalTags.identityScoped],
  meta: {
    title: "Concurrency Limit",
    description:
      "Limits concurrent task executions with semaphores, supporting shared keys and optional identity scoping.",
  },
  throws: [
    middlewareConcurrencyConflictError,
    middlewareConcurrencyQueueFullError,
    middlewareConcurrencyWaitTimeoutError,
  ],
  configSchema: concurrencyConfigPattern,
  dependencies: {
    state: concurrencyResource,
    identityContext: identityContextResource,
  },
  async run(
    execution,
    { state, identityContext },
    config: ConcurrencyMiddlewareConfig,
  ) {
    const { task, next, journal } = execution;
    assertConcurrencyConfig(config);

    const resolvedKey = resolveConcurrencyKey(
      config,
      task.definition.id,
      task.input,
    );
    let semaphore = config.semaphore;
    const identityNamespace = getIdentityNamespace(
      config.identityScope,
      identityContext?.tryUse,
    );

    if (config.coordination !== "local" && !semaphore && state.resilience) {
      const key =
        resolvedKey === undefined
          ? JSON.stringify([
              "task",
              getMiddlewareApplicationIdentity(execution, task.definition.id),
              identityNamespace,
            ])
          : sharedConcurrencyKey(resolvedKey, identityNamespace);
      const controller = getOrCreateTaskAbortController(journal);
      const link = getTaskAbortSignalLink(journal);
      try {
        return await state.resilience.withPermit(
          key,
          config.limit!,
          link.signal,
          (reason) => controller.abort(reason),
          () => next(task.input),
          config,
        );
      } finally {
        link.cleanup();
      }
    }
    let cleanupKey: string | undefined;
    if (!semaphore && config.limit !== undefined) {
      if (resolvedKey !== undefined) {
        const scopedKey = JSON.stringify([identityNamespace, resolvedKey]);
        const existing = state.semaphoresByKey.get(scopedKey);
        if (existing) {
          if (existing.limit !== config.limit) {
            middlewareConcurrencyConflictError.throw({
              key: `${identityNamespace}${IDENTITY_SCOPE_SEPARATOR}${resolvedKey}`,
              existingLimit: existing.limit,
              attemptedLimit: config.limit,
            });
          }
          // A declared key keeps its limit binding for the lifetime of the runtime.
          if (config.key !== undefined) existing.evictWhenIdle = false;
          semaphore = existing.semaphore;
        } else {
          semaphore = new Semaphore(config.limit);
          state.semaphores.add(semaphore);
          state.semaphoresByKey.set(scopedKey, {
            semaphore,
            limit: config.limit,
            evictWhenIdle: config.keyBuilder !== undefined,
          });
        }
        cleanupKey = scopedKey;
      } else {
        let semaphoresByIdentity = state.semaphoresByConfig.get(config);
        if (!semaphoresByIdentity) {
          semaphoresByIdentity = new Map<string, Semaphore>();
          state.semaphoresByConfig.set(config, semaphoresByIdentity);
        }

        semaphore = semaphoresByIdentity.get(identityNamespace);
        if (!semaphore) {
          semaphore = new Semaphore(config.limit);
          state.semaphores.add(semaphore);
          semaphoresByIdentity.set(identityNamespace, semaphore);
        }
      }
    }

    getOrCreateTaskAbortController(journal);
    const link = getTaskAbortSignalLink(journal);
    try {
      return await withMemoryPermit(semaphore!, config, link.signal, () =>
        next(task.input),
      );
    } finally {
      link.cleanup();
      if (cleanupKey !== undefined) {
        const pool = state.semaphoresByKey.get(cleanupKey);
        if (
          pool?.evictWhenIdle &&
          pool.semaphore === semaphore &&
          pool.semaphore.getAvailablePermits() === pool.limit
        ) {
          state.semaphoresByKey.delete(cleanupKey);
          state.semaphores.delete(pool.semaphore);
          pool.semaphore.dispose();
        }
      }
    }
  },
});

requireMiddlewareApplicationIdentity(concurrencyTaskMiddleware);
