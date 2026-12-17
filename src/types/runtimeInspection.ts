import type { IRuntime } from "./runner";
import type { RegisterableItem } from "./utilities";

/** Definition kinds exposed by the immutable runtime graph inspector. */
export type RuntimeInspectionKind =
  | "resource"
  | "task"
  | "event"
  | "hook"
  | "taskMiddleware"
  | "resourceMiddleware"
  | "tag"
  | "asyncContext"
  | "error";

/** A dependency edge resolved to its canonical runtime id. */
export interface IRuntimeInspectionDependency {
  /** Dependency-map key declared by the inspected definition. */
  readonly key: string;
  /** Canonical id of the registered dependency. */
  readonly id: string;
}

/** How middleware became part of the effective execution chain. */
export type RuntimeInspectionMiddlewareOrigin = "local" | "subtree";

/** A middleware attachment in effective execution order. */
export interface IRuntimeInspectionMiddleware {
  /** Canonical id of the registered middleware. */
  readonly id: string;
  /** Zero-based execution order; lower values wrap higher values. */
  readonly order: number;
  /** Whether the middleware is local or inherited from subtree policy. */
  readonly origin: RuntimeInspectionMiddlewareOrigin;
  /** Canonical id of the task/resource or subtree-policy resource that applied it. */
  readonly sourceId: string;
}

/** Root runtime API visibility for one definition. */
export interface IRuntimeInspectionRootAccess {
  /** Whether the root operator API can access the definition. */
  readonly accessible: boolean;
  /** Whether the root resource declared an explicit export surface. */
  readonly exportsDeclared: boolean;
  /** Whether the definition appears directly in the root export list. */
  readonly directlyExported: boolean;
}

/** Compiled winner information for a behavior-preserving override. */
export interface IRuntimeInspectionOverride {
  /** Canonical id whose registered behavior was replaced. */
  readonly baseCanonicalId: string;
  /** Source id carried by the base definition before canonical compilation. */
  readonly baseSourceId: string;
  /** Source id carried by the winning override; overrides intentionally preserve identity. */
  readonly winnerSourceId: string;
  /** Canonical resource id whose override declaration won. */
  readonly declaredByResourceId: string;
}

/** One resource lifecycle wave in execution order. */
export interface IRuntimeInspectionLifecycleWave {
  /** Zero-based wave order within its lifecycle phase. */
  readonly order: number;
  /** Whether resources in this wave execute concurrently. */
  readonly parallel: boolean;
  /** Canonical resource ids participating in this wave. */
  readonly resourceIds: readonly string[];
}

/** Reliable compiled resource ordering used by ready, cooldown, and dispose. */
export interface IRuntimeInspectionLifecycle {
  /** Dependency-first waves used by resource ready(). */
  readonly readyWaves: readonly IRuntimeInspectionLifecycleWave[];
  /** Dependent-first waves shared by resource cooldown() and dispose(). */
  readonly shutdownWaves: readonly IRuntimeInspectionLifecycleWave[];
}

/** Immutable explanation of one registered runtime definition. */
export interface IRuntimeDefinitionInspection {
  /** Registered definition kind. */
  readonly kind: RuntimeInspectionKind;
  /** Canonical id assigned by the compiled runtime graph. */
  readonly canonicalId: string;
  /** Original definition id recorded before canonical compilation, when known. */
  readonly sourceId?: string;
  /** Canonical id of the resource that owns this definition, when recorded. */
  readonly ownerId?: string;
  /** Whether a dependency factory has been resolved into its keyed map. */
  readonly dependenciesResolved: boolean;
  /** Declared dependencies resolved to canonical ids. */
  readonly dependencies: readonly IRuntimeInspectionDependency[];
  /** Effective task/resource middleware, including inherited subtree policy. */
  readonly middleware: readonly IRuntimeInspectionMiddleware[];
  /** Canonical ids of tags attached to the definition. */
  readonly tagIds: readonly string[];
  /** Compiled override winner information when this definition was overridden. */
  readonly override?: IRuntimeInspectionOverride;
  /** Root operator visibility and export status, when a root is available. */
  readonly rootAccess?: IRuntimeInspectionRootAccess;
}

/** Immutable snapshot of the compiled runtime graph. */
export interface IRuntimeGraphSnapshot {
  /** Canonical id of the runtime root resource, when bootstrapping has set it. */
  readonly rootId?: string;
  /** Resource lifecycle ordering retained by the compiled runtime. */
  readonly lifecycle: IRuntimeInspectionLifecycle;
  /** All registered runtime definitions ordered by canonical id. */
  readonly definitions: readonly IRuntimeDefinitionInspection[];
}

/** Runtime API surface that registered a global task interceptor. */
export type RuntimeGlobalTaskInterceptorSource =
  | "taskRunner"
  | "middlewareManager";

/** A global task interceptor installed before runtime lock. */
export interface IRuntimeGlobalTaskInterceptorInspection {
  /** Zero-based wrapping order; lower values wrap higher values. */
  readonly order: number;
  /** Runtime API surface that registered this interceptor. */
  readonly source: RuntimeGlobalTaskInterceptorSource;
  /** Canonical id of the resource that installed this interceptor, when known. */
  readonly ownerResourceId?: string;
  /** Function name of the interceptor when declared with a non-empty name. */
  readonly name?: string;
  /** True when registered via `taskRunner.intercept(..., { when })` with a filter predicate. */
  readonly filtered: boolean;
}

/** A global resource interceptor installed via `middlewareManager.intercept("resource", ...)`. */
export interface IRuntimeGlobalResourceInterceptorInspection {
  /** Zero-based wrapping order; lower values wrap higher values. */
  readonly order: number;
  /** Canonical id of the resource that installed this interceptor, when known. */
  readonly ownerResourceId?: string;
  /** Function name of the interceptor when declared with a non-empty name. */
  readonly name?: string;
}

/** A per-task interceptor installed via injected `task.intercept(...)`. */
export interface IRuntimeTaskLocalInterceptorInspection {
  /** Canonical id of the intercepted task. */
  readonly taskId: string;
  /** Zero-based wrapping order on this task; lower values wrap higher values. */
  readonly order: number;
  /** Canonical id of the resource that installed this interceptor, when known. */
  readonly ownerResourceId?: string;
  /** Function name of the interceptor when declared with a non-empty name. */
  readonly name?: string;
}

/** A per-middleware interceptor installed via `middlewareManager.interceptMiddleware(...)`. */
export interface IRuntimeMiddlewareInterceptorInspection {
  /** Canonical id of the intercepted middleware, or its recorded id when unregistered. */
  readonly middlewareId: string;
  /** Zero-based wrapping order on this middleware; lower values wrap higher values. */
  readonly order: number;
  /** Canonical id of the resource that installed this interceptor, when known. */
  readonly ownerResourceId?: string;
  /** Function name of the interceptor when declared with a non-empty name. */
  readonly name?: string;
}

/** A global event emission or hook execution interceptor installed via `eventManager`. */
export interface IRuntimeEventInterceptorInspection {
  /** Zero-based wrapping order; lower values wrap higher values. */
  readonly order: number;
  /** Canonical id of the resource that installed this interceptor, when known. */
  readonly ownerResourceId?: string;
  /** Function name of the interceptor when declared with a non-empty name. */
  readonly name?: string;
}

/** Immutable snapshot of active runtime interceptors installed before runtime lock. */
export interface IRuntimeInterceptorsSnapshot {
  /** Global task interceptors installed via `taskRunner.intercept` or `middlewareManager.intercept("task")`. */
  readonly globalTasks: readonly IRuntimeGlobalTaskInterceptorInspection[];
  /** Global resource interceptors installed via `middlewareManager.intercept("resource")`. */
  readonly globalResources: readonly IRuntimeGlobalResourceInterceptorInspection[];
  /** Per-task interceptors installed via injected `task.intercept(...)`, ordered by canonical task id then order. */
  readonly perTask: readonly IRuntimeTaskLocalInterceptorInspection[];
  /** Per-task-middleware interceptors installed via `middlewareManager.interceptMiddleware(taskMw, ...)`, ordered by middleware id then order. */
  readonly perTaskMiddleware: readonly IRuntimeMiddlewareInterceptorInspection[];
  /** Per-resource-middleware interceptors installed via `middlewareManager.interceptMiddleware(resourceMw, ...)`, ordered by middleware id then order. */
  readonly perResourceMiddleware: readonly IRuntimeMiddlewareInterceptorInspection[];
  /** Global event emission interceptors installed via `eventManager.intercept(...)`. */
  readonly eventEmissions: readonly IRuntimeEventInterceptorInspection[];
  /** Global hook execution interceptors installed via `eventManager.interceptHook(...)`. */
  readonly hookExecutions: readonly IRuntimeEventInterceptorInspection[];
}

/** Read-only tooling surface for inspecting a compiled runtime graph. */
export interface IRuntimeInspector {
  /** Returns an immutable snapshot of every registered definition. */
  snapshot(): IRuntimeGraphSnapshot;
  /** Explains one registered definition or canonical id. */
  explain(
    definitionOrCanonicalId: RegisterableItem | string,
  ): IRuntimeDefinitionInspection;
  /** Returns an immutable snapshot of active runtime interceptors installed before runtime lock. */
  interceptors(): IRuntimeInterceptorsSnapshot;
}

/** Runtime contract with the additive compiled-graph inspection surface. */
export interface IInspectableRuntime<V = unknown> extends IRuntime<V> {
  /** Returns the stable, read-only inspector for this runtime graph. */
  inspect(): IRuntimeInspector;
}
