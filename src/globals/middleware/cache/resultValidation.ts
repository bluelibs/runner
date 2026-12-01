import { isNativeMatchSchema } from "../../../tools/check/compiledSchema";
import type { IValidationSchema } from "../../../types/utilities";
import {
  isBuiltInCacheProvider,
  type CacheHitEnvelope,
  type CacheProvider,
} from "./shared";

/** Returns true when a restored external cache value is safe to serve. */
export type CachedResultValidator = (
  value: unknown,
) => boolean | Promise<boolean>;

type CacheHitReader = (
  hit: CacheHitEnvelope,
) => Promise<CacheHitEnvelope | undefined>;

/** A null reader bypasses the provider because the stored shape is unknown. */
export function resolveCacheHitReader(
  provider: CacheProvider,
  resultSchema: IValidationSchema | undefined,
  validateCachedResult: CachedResultValidator | undefined,
): CacheHitReader | null | undefined {
  if (isBuiltInCacheProvider(provider)) return undefined;

  const nativeSchema = isNativeMatchSchema(resultSchema)
    ? resultSchema
    : undefined;
  if (!nativeSchema && !validateCachedResult) {
    return resultSchema ? null : undefined;
  }

  return async (hit) => {
    try {
      const { value } = hit;
      // Match can hydrate a stored class shape. An opaque parser may transform
      // its output again and can only run on the fresh task result.
      const result = nativeSchema ? nativeSchema.parse(value) : value;
      if (
        validateCachedResult &&
        (await validateCachedResult(result)) !== true
      ) {
        return undefined;
      }
      return { value: result };
    } catch {
      return undefined;
    }
  };
}
