import { lockedError } from "../../errors";
import type {
  IRuntimeGlobalResourceInterceptorInspection,
  IRuntimeGlobalTaskInterceptorInspection,
  IRuntimeMiddlewareInterceptorInspection,
  RuntimeGlobalTaskInterceptorSource,
} from "../../types/runtimeInspection";
import {
  TaskMiddlewareInterceptor,
  ResourceMiddlewareInterceptor,
} from "./types";

type InterceptorRecord<TInterceptor> = {
  interceptor: TInterceptor;
  ownerResourceId?: string;
  name?: string;
};

type GlobalTaskInterceptorRecord =
  InterceptorRecord<TaskMiddlewareInterceptor> & {
    source: RuntimeGlobalTaskInterceptorSource;
    filtered: boolean;
  };

type PerMiddlewareInterceptorRecord<TInterceptor> =
  InterceptorRecord<TInterceptor> & {
    targetId: string;
  };

export type GlobalTaskInterceptorMetadata = {
  source?: RuntimeGlobalTaskInterceptorSource;
  filtered?: boolean;
  name?: string;
};

export type MiddlewareInterceptorInspectionSnapshot = {
  globalTasks: readonly IRuntimeGlobalTaskInterceptorInspection[];
  globalResources: readonly IRuntimeGlobalResourceInterceptorInspection[];
  perTaskMiddleware: readonly IRuntimeMiddlewareInterceptorInspection[];
  perResourceMiddleware: readonly IRuntimeMiddlewareInterceptorInspection[];
};

export type InterceptorOwnerSnapshot = {
  globalTaskInterceptorOwnerIds: readonly string[];
  globalResourceInterceptorOwnerIds: readonly string[];
  perTaskMiddlewareInterceptorOwnerIds: Readonly<
    Record<string, readonly string[]>
  >;
  perResourceMiddlewareInterceptorOwnerIds: Readonly<
    Record<string, readonly string[]>
  >;
};

function resolveInterceptorName(
  interceptor: { readonly name: string },
  explicitName?: string,
): string | undefined {
  const candidate = explicitName ?? interceptor.name;
  return candidate.length > 0 ? candidate : undefined;
}

/**
 * Centralized registry for all interceptor types.
 * Manages storage and retrieval of global and per-middleware interceptors.
 */
export class InterceptorRegistry {
  private taskInterceptors: GlobalTaskInterceptorRecord[] = [];
  private resourceInterceptors: InterceptorRecord<ResourceMiddlewareInterceptor>[] =
    [];
  private perTaskMiddleware: Map<
    string,
    PerMiddlewareInterceptorRecord<TaskMiddlewareInterceptor>[]
  > = new Map();
  private perResourceMiddleware: Map<
    string,
    PerMiddlewareInterceptorRecord<ResourceMiddlewareInterceptor>[]
  > = new Map();

  #isLocked = false;

  get isLocked(): boolean {
    return this.#isLocked;
  }

  lock(): void {
    this.#isLocked = true;
  }

  private checkLock(): void {
    if (this.#isLocked) {
      lockedError.throw({ what: "MiddlewareManager" });
    }
  }

  addGlobalTaskInterceptor(
    interceptor: TaskMiddlewareInterceptor,
    ownerResourceId?: string,
    metadata?: GlobalTaskInterceptorMetadata,
  ): void {
    this.checkLock();
    this.taskInterceptors.push({
      interceptor,
      ownerResourceId,
      source: metadata?.source ?? "middlewareManager",
      filtered: metadata?.filtered ?? false,
      name: resolveInterceptorName(interceptor, metadata?.name),
    });
  }

  addGlobalResourceInterceptor(
    interceptor: ResourceMiddlewareInterceptor,
    ownerResourceId?: string,
  ): void {
    this.checkLock();
    this.resourceInterceptors.push({
      interceptor,
      ownerResourceId,
      name: resolveInterceptorName(interceptor),
    });
  }

  addTaskMiddlewareInterceptor(
    middlewareId: string,
    interceptor: TaskMiddlewareInterceptor,
    ownerResourceId?: string,
    canonicalMiddlewareId: string = middlewareId,
  ): void {
    this.checkLock();
    if (!this.perTaskMiddleware.has(middlewareId)) {
      this.perTaskMiddleware.set(middlewareId, []);
    }
    this.perTaskMiddleware.get(middlewareId)!.push({
      interceptor,
      ownerResourceId,
      name: resolveInterceptorName(interceptor),
      targetId: canonicalMiddlewareId,
    });
  }

  addResourceMiddlewareInterceptor(
    middlewareId: string,
    interceptor: ResourceMiddlewareInterceptor,
    ownerResourceId?: string,
    canonicalMiddlewareId: string = middlewareId,
  ): void {
    this.checkLock();
    if (!this.perResourceMiddleware.has(middlewareId)) {
      this.perResourceMiddleware.set(middlewareId, []);
    }
    this.perResourceMiddleware.get(middlewareId)!.push({
      interceptor,
      ownerResourceId,
      name: resolveInterceptorName(interceptor),
      targetId: canonicalMiddlewareId,
    });
  }

  getGlobalTaskInterceptors(): readonly TaskMiddlewareInterceptor[] {
    return Object.freeze(
      this.taskInterceptors.map((record) => record.interceptor),
    );
  }

  getGlobalResourceInterceptors(): readonly ResourceMiddlewareInterceptor[] {
    return Object.freeze(
      this.resourceInterceptors.map((record) => record.interceptor),
    );
  }

  getTaskMiddlewareInterceptors(
    middlewareId: string,
  ): readonly TaskMiddlewareInterceptor[] {
    const interceptors = this.perTaskMiddleware.get(middlewareId) ?? [];
    return Object.freeze(interceptors.map((record) => record.interceptor));
  }

  getResourceMiddlewareInterceptors(
    middlewareId: string,
  ): readonly ResourceMiddlewareInterceptor[] {
    const interceptors = this.perResourceMiddleware.get(middlewareId) ?? [];
    return Object.freeze(interceptors.map((record) => record.interceptor));
  }

  getInspectionSnapshot(): MiddlewareInterceptorInspectionSnapshot {
    return {
      globalTasks: this.taskInterceptors.map((record, order) => ({
        order,
        source: record.source,
        ownerResourceId: record.ownerResourceId,
        name: record.name,
        filtered: record.filtered,
      })),
      globalResources: this.resourceInterceptors.map((record, order) => ({
        order,
        ownerResourceId: record.ownerResourceId,
        name: record.name,
      })),
      perTaskMiddleware: this.extractPerMiddlewareInspection(
        this.perTaskMiddleware,
      ),
      perResourceMiddleware: this.extractPerMiddlewareInspection(
        this.perResourceMiddleware,
      ),
    };
  }

  private extractPerMiddlewareInspection<TInterceptor>(
    map: ReadonlyMap<
      string,
      readonly PerMiddlewareInterceptorRecord<TInterceptor>[]
    >,
  ): IRuntimeMiddlewareInterceptorInspection[] {
    const entries: IRuntimeMiddlewareInterceptorInspection[] = [];
    for (const records of map.values()) {
      records.forEach((record, order) => {
        entries.push({
          middlewareId: record.targetId,
          order,
          ownerResourceId: record.ownerResourceId,
          name: record.name,
        });
      });
    }
    return entries.sort(
      (left, right) =>
        left.middlewareId.localeCompare(right.middlewareId) ||
        left.order - right.order,
    );
  }

  getOwnerSnapshot(): InterceptorOwnerSnapshot {
    return Object.freeze({
      globalTaskInterceptorOwnerIds: this.extractOwnerIds(
        this.taskInterceptors,
      ),
      globalResourceInterceptorOwnerIds: this.extractOwnerIds(
        this.resourceInterceptors,
      ),
      perTaskMiddlewareInterceptorOwnerIds: this.extractOwnerIdsMap(
        this.perTaskMiddleware,
      ),
      perResourceMiddlewareInterceptorOwnerIds: this.extractOwnerIdsMap(
        this.perResourceMiddleware,
      ),
    });
  }

  private extractOwnerIds<TInterceptor>(
    records: readonly InterceptorRecord<TInterceptor>[],
  ): readonly string[] {
    const uniqueOwnerIds = new Set<string>();
    for (const record of records) {
      if (!record.ownerResourceId) {
        continue;
      }
      uniqueOwnerIds.add(record.ownerResourceId);
    }
    return Object.freeze(Array.from(uniqueOwnerIds));
  }

  private extractOwnerIdsMap<TInterceptor>(
    map: ReadonlyMap<string, readonly InterceptorRecord<TInterceptor>[]>,
  ): Readonly<Record<string, readonly string[]>> {
    const ownerIdsByMiddlewareId: Record<string, readonly string[]> = {};

    for (const [middlewareId, records] of map.entries()) {
      const ownerIds = this.extractOwnerIds(records);
      if (ownerIds.length === 0) {
        continue;
      }
      ownerIdsByMiddlewareId[middlewareId] = ownerIds;
    }

    return Object.freeze(ownerIdsByMiddlewareId);
  }
}
