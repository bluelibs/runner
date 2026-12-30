import {
  check,
  Match,
  r,
  run,
  Serializer,
  type InferValidationSchemaInput,
  type IRuntime,
  type StandardSchemaV1,
} from "../../../index";

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type AssertTrue<T extends true> = T;

// Standard Schema with explicit input -> output transform metadata
declare const emailTransformSchema: StandardSchemaV1<
  { rawEmail: string },
  { email: string; normalized: true }
>;

// Minimal Standard Schema without optional `types` property (validate-only inference)
declare const minimalStandardSchema: {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "minimal";
    readonly validate: (value: unknown) => { readonly value: { id: number } };
  };
};

// A schema whose optional `types.output` is explicitly unknown still infers
// the output returned from validate().
declare const unknownOutputStandardSchema: {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "unknown-output";
    readonly types?: { readonly input: unknown; readonly output: unknown };
    readonly validate: (value: unknown) => {
      readonly value: { id: number };
    };
  };
};

// Callable Standard Schema (ArkType-style)
declare const callableStandardSchema: ((value: unknown) => unknown) &
  StandardSchemaV1<string, { slug: string }>;

export type _InferredTransform = AssertTrue<
  AssertEqual<
    InferValidationSchemaInput<typeof emailTransformSchema>,
    { email: string; normalized: true }
  >
>;
export type _InferredMinimal = AssertTrue<
  AssertEqual<
    InferValidationSchemaInput<typeof minimalStandardSchema>,
    { id: number }
  >
>;
export type _InferredUnknownOutput = AssertTrue<
  AssertEqual<
    InferValidationSchemaInput<typeof unknownOutputStandardSchema>,
    { id: number }
  >
>;
export type _InferredCallable = AssertTrue<
  AssertEqual<
    InferValidationSchemaInput<typeof callableStandardSchema>,
    { slug: string }
  >
>;
export type _MatchInferStandard = AssertTrue<
  AssertEqual<
    Match.infer<typeof emailTransformSchema>,
    { email: string; normalized: true }
  >
>;

// Verify check() and Serializer.parse() return types
export function checkInference(value: unknown) {
  const checked = check(value, emailTransformSchema);
  const _checkOk: AssertTrue<
    AssertEqual<typeof checked, { email: string; normalized: true }>
  > = true;

  const serializer = new Serializer();
  const parsed = serializer.parse("{}", { schema: callableStandardSchema });
  const _parseOk: AssertTrue<AssertEqual<typeof parsed, { slug: string }>> =
    true;

  return { checked, parsed, _checkOk, _parseOk };
}

// Verify fluent builders infer Standard Schema output types
const typedTask = r
  .task("typedTask")
  .inputSchema(emailTransformSchema)
  .resultSchema(minimalStandardSchema)
  .run(async (input) => {
    const _email: string = input.email;
    const _norm: true = input.normalized;
    void _email;
    void _norm;
    return { id: 1 };
  })
  .build();

const typedEvent = r
  .event("typedEvent")
  .payloadSchema(callableStandardSchema)
  .build();

const typedResource = r
  .resource("typedResource")
  .configSchema(minimalStandardSchema)
  .init(async (config) => {
    const _id: number = config.id;
    return _id;
  })
  .build();

const typedError = r
  .error("typedError")
  .dataSchema(minimalStandardSchema)
  .format((data) => `${data.id}`)
  .build();

const typedCtx = r
  .asyncContext("typedCtx")
  .configSchema(callableStandardSchema)
  .build();

// Verify Symbol.asyncDispose and run(app, { overrides }) typing
export async function verifyDxTypes() {
  const app = r
    .resource("app")
    .register([
      typedTask,
      typedEvent,
      typedResource.with({ id: 1 }),
      typedError,
      typedCtx,
    ])
    .build();

  await using runtime = await run(app, {
    overrides: [
      r.override(typedTask, async () => ({ id: 2 })),
      null,
      undefined,
    ],
  });

  const asAsyncDisposable: AsyncDisposable = runtime;
  const asIRuntime: IRuntime<unknown> = runtime;
  // IRuntime stays backward-compatible without requiring [Symbol.asyncDispose].
  const mockIRuntime: IRuntime<string> = {
    state: "running",
    runOptions: runtime.runOptions,
    root: app as never,
    runTask: runtime.runTask,
    emitEvent: runtime.emitEvent,
    getResourceValue: runtime.getResourceValue,
    getLazyResourceValue: runtime.getLazyResourceValue,
    getResourceConfig: runtime.getResourceConfig,
    getHealth: runtime.getHealth,
    pause: runtime.pause,
    resume: runtime.resume,
    recoverWhen: runtime.recoverWhen,
    dispose: runtime.dispose,
  };
  void asAsyncDisposable;
  void asIRuntime;
  void mockIRuntime;

  const out = await runtime.runTask(typedTask, {
    email: "a@b.com",
    normalized: true,
  });
  const _outCheck: AssertTrue<AssertEqual<typeof out, { id: number }>> = true;
  return _outCheck;
}
