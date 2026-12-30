/**
 * Standard Schema v1 path segment descriptor.
 */
export interface StandardSchemaV1PathSegment {
  /** Property key representing one step in an issue path. */
  readonly key: PropertyKey;
}

/**
 * Standard Schema v1 validation issue.
 */
export interface StandardSchemaV1Issue {
  /** Human-readable validation error message. */
  readonly message: string;
  /** Optional path from the root value to the failing field. */
  readonly path?:
    | ReadonlyArray<PropertyKey | StandardSchemaV1PathSegment>
    | undefined;
}

/**
 * Standard Schema v1 validation result.
 */
export type StandardSchemaV1Result<Output> =
  | {
      /** Validated (and optionally transformed) output value. */
      readonly value: Output;
      readonly issues?: undefined;
    }
  | {
      /** Validation issues reported when validation fails. */
      readonly issues: ReadonlyArray<StandardSchemaV1Issue>;
    };

/**
 * Standard Schema v1 type metadata carrying inferred input and output types.
 */
export interface StandardSchemaV1Types<Input = unknown, Output = Input> {
  /** Input type accepted by the schema before transforms. */
  readonly input: Input;
  /** Output type produced by the schema after validation and transforms. */
  readonly output: Output;
}

/**
 * Standard Schema v1 validation options.
 */
export interface StandardSchemaV1Options {
  /** Vendor-specific options passed through to the validator. */
  readonly libraryOptions?: Record<string, unknown> | undefined;
}

/**
 * Standard JSON Schema v1 target identifier supported by Runner's adapter.
 */
export type StandardJSONSchemaV1Target =
  | "draft-2020-12"
  | "draft-07"
  | "openapi-3.0"
  | (string & {});

/**
 * Options for a Standard JSON Schema v1 conversion.
 */
export interface StandardJSONSchemaV1Options {
  /** Requested JSON Schema target. */
  readonly target: StandardJSONSchemaV1Target;
  /** Vendor-specific options passed through to the converter. */
  readonly libraryOptions?: Record<string, unknown> | undefined;
}

/**
 * Optional Standard JSON Schema v1 conversion hooks exposed under `"~standard"`.
 */
export interface StandardJSONSchemaV1Props {
  /** Generates JSON Schema for the schema's input representation. */
  readonly input: (
    options: StandardJSONSchemaV1Options,
  ) => Record<string, unknown>;
  /** Generates JSON Schema for the schema's output representation. */
  readonly output: (
    options: StandardJSONSchemaV1Options,
  ) => Record<string, unknown>;
}

/**
 * Standard Schema v1 runtime metadata object exposed at `schema["~standard"]`.
 */
export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  /** Standard Schema specification version (always `1`). */
  readonly version: 1;
  /** Vendor name of the schema library (for example `"valibot"`, `"arktype"`, `"zod"`). */
  readonly vendor: string;
  /** Validates an unknown value and returns either `{ value }` or `{ issues }`. */
  readonly validate: (
    value: unknown,
    options?: StandardSchemaV1Options | undefined,
  ) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
  /** Optional type-only metadata used for static input/output inference. */
  readonly types?: StandardSchemaV1Types<Input, Output> | undefined;
  /** Optional Standard JSON Schema v1 conversion hooks. */
  readonly jsonSchema?: StandardJSONSchemaV1Props | undefined;
}

/**
 * Minimal structural Standard Schema v1 contract supported across Runner schema slots.
 *
 * Compatible with libraries implementing the Standard Schema v1 specification,
 * including Valibot, ArkType, and Zod v3.24+/v4.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  /** Standard Schema v1 protocol metadata and validator. */
  readonly "~standard": StandardSchemaV1Props<Input, Output>;
}

type InferStandardSchemaValidatedOutput<TSchema> = TSchema extends {
  readonly "~standard": {
    readonly validate: (...args: any[]) => infer TResult;
  };
}
  ? Awaited<TResult> extends infer TResolved
    ? TResolved extends { readonly value: infer TValue }
      ? TValue
      : never
    : never
  : never;

/**
 * Infers the validated output type from a {@link StandardSchemaV1} schema.
 */
export type InferStandardSchemaOutput<TSchema> = TSchema extends {
  readonly "~standard": {
    readonly version: 1;
    readonly types?: { readonly output: infer TOutput } | undefined;
  };
}
  ? unknown extends TOutput
    ? [InferStandardSchemaValidatedOutput<TSchema>] extends [never]
      ? TOutput
      : InferStandardSchemaValidatedOutput<TSchema>
    : TOutput
  : TSchema extends StandardSchemaV1<any, infer TValidateOutput>
    ? TValidateOutput
    : never;
