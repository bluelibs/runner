import { retentionDelay, type ExecutionRetention } from "../core/retention";
import { defineTag } from "../../../definers/defineTag";
import { genericError } from "../../../errors";
import { Match } from "../../../tools/check";
import type { IEventDefinition } from "../../../types/event";
import type { AnyTask } from "../../../types/task";
import { isTask } from "../../../definers/tools";

export type DurableWorkflowSignalDefinition = Pick<
  IEventDefinition<unknown>,
  "id"
>;

/** Fixed-window admission policy for durable workflow attempts. */
export interface DurableWorkflowRateLimit {
  /** Window duration in milliseconds. */
  windowMs: number;
  /** Maximum workflow attempts admitted during one window. */
  max: number;
}

/** Global admission policy shared by every worker using the durable store. */
export type DurableWorkflowConcurrency = number | DurableWorkflowRateLimit;

export interface DurableWorkflowTagConfig {
  /** Overrides successful execution history retention for this workflow. */
  retention?: ExecutionRetention;
  /**
   * Default scheduling priority for executions of this workflow. Explicit
   * start and schedule priorities override it; omitted means `0`.
   */
  priority?: number;
  /**
   * Optional stable durable workflow key persisted across refactors.
   * When omitted, durable falls back to the canonical runtime task id.
   */
  key?: string;
  /** Optional immutable implementation version. Omit to preserve legacy unversioned routing. */
  version?: number;
  /** Typed Runner tasks accepted as tracked commands by this workflow version. */
  commands?: AnyTask[];
  /**
   * Optional domain/category to group workflows (eg. "orders", "billing").
   */
  category?: string;
  /**
   * Optional metadata for dashboards/tooling.
   */
  metadata?: Record<string, unknown>;
  /**
   * Optional durable signal contract. When omitted, any signal is allowed for
   * backwards compatibility. When provided, only these local signal ids may be
   * used by the workflow.
   */
  signals?: DurableWorkflowSignalDefinition[];
  /**
   * Optional global attempt admission policy.
   *
   * A number caps simultaneously running attempts. A fixed-window object caps
   * attempt admissions during each window. Both policies coordinate through
   * the durable store, so the limit is shared across workers.
   */
  concurrency?: DurableWorkflowConcurrency;
}

const positiveInteger = Match.Range({ min: 1, integer: true });
const safeInteger = Match.Range({
  min: Number.MIN_SAFE_INTEGER,
  max: Number.MAX_SAFE_INTEGER,
  integer: true,
});

const durableWorkflowConfigPattern = Match.compile({
  key: Match.Optional(Match.NonEmptyString),
  priority: Match.Optional(safeInteger),
  version: Match.Optional(positiveInteger),
  commands: Match.Optional(
    Match.ArrayOf(Match.Where((value): value is AnyTask => isTask(value))),
  ),
  category: Match.Optional(String),
  metadata: Match.Optional(Object),
  retention: Match.Optional({
    onComplete: Match.OneOf("retain", "delete", {
      afterMs: Match.Range({ min: 0 }),
    }),
    receipts: Match.Optional(
      Match.OneOf("retain", "delete", {
        afterMs: Match.Range({ min: 0 }),
      }),
    ),
  }),
  signals: Match.Optional(
    Match.ArrayOf(Match.ObjectIncluding({ id: Match.NonEmptyString })),
  ),
  concurrency: Match.Optional(
    Match.OneOf(positiveInteger, {
      windowMs: positiveInteger,
      max: positiveInteger,
    }),
  ),
});

const durableWorkflowConfigSchema = {
  parse(input: unknown): DurableWorkflowTagConfig {
    const config = durableWorkflowConfigPattern.parse(input);
    retentionDelay(config.retention);
    const signalIds = config.signals?.map((signal) => signal.id) ?? [];
    const uniqueSignalIds = new Set(signalIds);

    if (uniqueSignalIds.size !== signalIds.length) {
      throw genericError.new({
        message:
          "durableWorkflow.signals must contain unique local signal ids.",
      });
    }

    return config;
  },
};

export function getDeclaredDurableWorkflowSignalIds(
  task: Pick<AnyTask, "id" | "tags"> | undefined,
): ReadonlySet<string> | null {
  if (!task) return null;
  const config = durableWorkflowTag.extract(task.tags ?? []);
  if (!config?.signals) return null;

  return new Set(config.signals.map((signal) => signal.id));
}

export function getDurableWorkflowKey(
  task: Pick<AnyTask, "id" | "tags"> | undefined,
  canonicalTaskId?: string,
): string | undefined {
  if (!task) return canonicalTaskId;
  const config = durableWorkflowTag.extract(task.tags ?? []);
  return config?.key ?? canonicalTaskId ?? task.id;
}

/** Returns the explicitly declared implementation version, never inventing one for legacy tasks. */
export function getDurableWorkflowVersion(
  task: Pick<AnyTask, "tags">,
): number | undefined {
  return durableWorkflowTag.extract(task)?.version;
}

/** Returns the workflow's global attempt-admission policy, when configured. */
export function getDurableWorkflowConcurrency(
  task: Pick<AnyTask, "id" | "tags"> | undefined,
): DurableWorkflowConcurrency | undefined {
  if (!task) return undefined;
  return durableWorkflowTag.extract(task.tags ?? [])?.concurrency;
}

/** Returns the workflow descriptor's default scheduling priority, when declared. */
export function getDurableWorkflowPriority(
  task: Pick<AnyTask, "id" | "tags">,
): number | undefined {
  return durableWorkflowTag.extract(task)?.priority;
}

/**
 * Marks a task as a durable workflow for runtime discovery.
 */
export const durableWorkflowTag = defineTag<DurableWorkflowTagConfig>({
  id: "durableWorkflow",
  configSchema: durableWorkflowConfigSchema,
  meta: {
    title: "Durable Workflow",
    description:
      "Marks tasks intended to run as durable workflows so they can be discovered at runtime.",
  },
});
