import type {
  StandardSchemaV1,
  StandardSchemaV1Issue,
  StandardSchemaV1PathSegment,
} from "../types/standardSchema";
import type { IValidationSchema } from "../types/utilities";

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function extractPathKey(
  segment: PropertyKey | StandardSchemaV1PathSegment,
): PropertyKey {
  if (typeof segment === "object" && segment !== null && "key" in segment) {
    return segment.key;
  }

  return segment;
}

function formatIssuePath(
  path: ReadonlyArray<PropertyKey | StandardSchemaV1PathSegment>,
): string {
  let result = "$";

  for (const segment of path) {
    const key = extractPathKey(segment);
    if (typeof key === "number") {
      result += `[${key}]`;
    } else if (typeof key === "symbol") {
      result += `[${String(key)}]`;
    } else {
      result += `.${key}`;
    }
  }

  return result;
}

/**
 * Formats Standard Schema v1 issues into a readable error summary.
 */
export function formatStandardSchemaIssues(
  issues: ReadonlyArray<StandardSchemaV1Issue>,
): string {
  if (issues.length === 0) {
    return "Standard Schema validation failed.";
  }

  return issues
    .map((issue) =>
      issue.path && issue.path.length > 0
        ? `${formatIssuePath(issue.path)}: ${issue.message}`
        : issue.message,
    )
    .join("; ");
}

/**
 * Guards whether a value implements the Standard Schema v1 `"~standard"` contract.
 * Accepts both plain objects (e.g. Valibot, Zod, Effect) and callable functions
 * (e.g. ArkType).
 */
export function isStandardSchemaV1<T = unknown>(
  value: unknown,
): value is StandardSchemaV1<unknown, T> {
  if (
    (typeof value !== "object" && typeof value !== "function") ||
    value === null
  ) {
    return false;
  }

  const standard = (value as { "~standard"?: unknown })["~standard"];
  if (typeof standard !== "object" || standard === null) {
    return false;
  }

  const candidate = standard as { version?: unknown; validate?: unknown };
  return candidate.version === 1 && typeof candidate.validate === "function";
}

/**
 * Adapts a Standard Schema v1 object into Runner's synchronous
 * {@link IValidationSchema} contract. Async validators fail fast.
 */
export function toValidationSchemaFromStandard<T>(
  schema: StandardSchemaV1<unknown, T>,
  createError: (message: string) => Error,
): IValidationSchema<T> {
  const standard = schema["~standard"];

  const adapter: IValidationSchema<T> = {
    parse(input: unknown): T {
      const result = standard.validate(input);
      if (isPromiseLike(result)) {
        // Observe rejections before throwing synchronously so discarded async
        // validator results do not trigger unhandledRejection in the host.
        result.then(undefined, () => {});
        throw createError(
          "Async Standard Schema validators are not supported because Runner schema validation is synchronous.",
        );
      }

      if (result.issues !== undefined) {
        throw createError(formatStandardSchemaIssues(result.issues));
      }

      return result.value;
    },
  };

  if (typeof standard.jsonSchema?.input === "function") {
    const jsonSchema = standard.jsonSchema;
    adapter.toJSONSchema = () => jsonSchema.input({ target: "draft-2020-12" });
  }

  return adapter;
}
