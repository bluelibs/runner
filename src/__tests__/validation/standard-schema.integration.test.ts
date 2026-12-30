import { z } from "zod";
import { check, errors, r, run, Serializer } from "../../index";
import type { StandardSchemaV1 } from "../../types/standardSchema";

function makeStandardSchema<TInput, TOutput = TInput>(
  validate: (value: unknown) =>
    | { value: TOutput }
    | {
        issues: Array<{
          message: string;
          path?: Array<PropertyKey | { key: PropertyKey }>;
        }>;
      }
    | Promise<{ value: TOutput }>,
  options?: { callable?: boolean; jsonSchema?: Record<string, unknown> },
): StandardSchemaV1<TInput, TOutput> {
  const standard = {
    version: 1 as const,
    vendor: options?.callable ? "arktype-sim" : "valibot-sim",
    validate,
    ...(options?.jsonSchema
      ? {
          jsonSchema: {
            input: () => options.jsonSchema!,
            output: () => options.jsonSchema!,
          },
        }
      : {}),
  };

  if (options?.callable) {
    return Object.assign((value: unknown) => value, {
      "~standard": standard,
    }) as unknown as StandardSchemaV1<TInput, TOutput>;
  }

  return { "~standard": standard };
}

describe("Standard Schema v1 integration across Runner boundaries", () => {
  it("validates and transforms across tasks, resources, events, tags, middleware, and asyncContexts", async () => {
    const emailInputSchema = makeStandardSchema<
      { email: string },
      { email: string }
    >((value) => {
      if (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { email?: unknown }).email === "string" &&
        (value as { email: string }).email.includes("@")
      ) {
        return {
          value: {
            email: (value as { email: string }).email.trim().toLowerCase(),
          },
        };
      }
      return {
        issues: [{ message: "Invalid email", path: [{ key: "email" }] }],
      };
    });

    const resultSchema = makeStandardSchema<{ ok: boolean }, { ok: boolean }>(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        typeof (value as { ok?: unknown }).ok === "boolean"
          ? { value: value as { ok: boolean } }
          : { issues: [{ message: "Expected { ok: boolean }" }] },
      { callable: true },
    );

    const configSchema = makeStandardSchema<
      { prefix: string },
      { prefix: string }
    >((value) =>
      typeof value === "object" &&
      value !== null &&
      typeof (value as { prefix?: unknown }).prefix === "string"
        ? {
            value: {
              prefix: (value as { prefix: string }).prefix.toUpperCase(),
            },
          }
        : { issues: [{ message: "Missing prefix", path: ["prefix"] }] },
    );

    const tenantCtx = r
      .asyncContext("tenant")
      .configSchema(
        makeStandardSchema<string, string>((value) =>
          typeof value === "string" && value.length > 0
            ? { value: value.trim() }
            : { issues: [{ message: "Tenant must be non-empty" }] },
        ),
      )
      .build();

    const routeTag = r.tag("route").configSchema(configSchema).build();
    const auditMw = r.middleware
      .task("audit")
      .configSchema(configSchema)
      .run(async ({ task, next }) => next(task.input))
      .build();

    const userCreated = r
      .event("userCreated")
      .payloadSchema(emailInputSchema)
      .build();
    const receivedEvents: string[] = [];
    const onUserCreated = r
      .hook("onUserCreated")
      .on(userCreated)
      .run(async (event) => {
        receivedEvents.push(event.data.email);
      })
      .build();

    const configRes = r
      .resource("configRes")
      .configSchema(configSchema)
      .resultSchema(configSchema)
      .init(async (cfg) => cfg)
      .build();

    const createUser = r
      .task("createUser")
      .tags([routeTag.with({ prefix: "api" })])
      .middleware([auditMw.with({ prefix: "mw" })])
      .inputSchema(emailInputSchema)
      .resultSchema(resultSchema)
      .dependencies({ userCreated, configRes })
      .run(async (input, { userCreated: emit, configRes: cfg }) => {
        expect(cfg.prefix).toBe("APP");
        await emit({ email: input.email });
        return { ok: true };
      })
      .build();

    const app = r
      .resource("app")
      .register([
        tenantCtx,
        routeTag,
        auditMw,
        userCreated,
        onUserCreated,
        configRes.with({ prefix: "app" }),
        createUser,
      ])
      .build();

    await using runtime = await run(app);

    const out = await tenantCtx.provide("  acme ", () => {
      expect(tenantCtx.use()).toBe("acme");
      return runtime.runTask(createUser, { email: "  ADA@EXAMPLE.COM " });
    });

    expect(out).toEqual({ ok: true });
    expect(receivedEvents).toEqual(["ada@example.com"]);

    await expect(
      runtime.runTask(createUser, { email: "invalid" }),
    ).rejects.toThrow(/\$\.email: Invalid email/);
    expect(() => tenantCtx.provide("", () => {})).toThrow(
      /Tenant must be non-empty/,
    );
  });

  it("supports Standard Schema in r.error().dataSchema(), check(), and Serializer.parse()", () => {
    const callableErrorSchema = makeStandardSchema<
      { userId: string },
      { userId: string }
    >(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        typeof (value as { userId?: unknown }).userId === "string" &&
        (value as { userId: string }).userId.length > 0
          ? { value: { userId: (value as { userId: string }).userId.trim() } }
          : { issues: [{ message: "userId required", path: ["userId"] }] },
      { callable: true },
    );

    const userNotFound = r
      .error("userNotFound")
      .dataSchema(callableErrorSchema)
      .format((data) => `Missing ${data.userId}`)
      .build();

    expect(userNotFound.new({ userId: " u1 " }).message).toBe("Missing u1");
    expect(() => userNotFound.new({ userId: "" })).toThrow(
      /\$\.userId: userId required/,
    );

    expect(check({ userId: " u2 " }, callableErrorSchema)).toEqual({
      userId: "u2",
    });
    expect(() => check({ userId: "" }, callableErrorSchema)).toThrow(
      /\$\.userId: userId required/,
    );

    const serializer = new Serializer();
    expect(
      serializer.parse('{"userId":" u3 "}', { schema: callableErrorSchema }),
    ).toEqual({ userId: "u3" });
    expect(() =>
      serializer.deserialize('{"userId":""}', { schema: callableErrorSchema }),
    ).toThrow(/\$\.userId: userId required/);
  });

  it("keeps Zod v4 .parse() precedence intact while working with stripped Standard Schema", async () => {
    const zodSchema = z.object({ count: z.number().int() });
    const pureStandard: StandardSchemaV1<{ count: number }, { count: number }> =
      {
        "~standard": zodSchema["~standard"],
      };

    const zodTask = r
      .task("zodTask")
      .inputSchema(zodSchema)
      .run(async (input) => input.count)
      .build();
    const stdTask = r
      .task("stdTask")
      .inputSchema(pureStandard)
      .run(async (input) => input.count)
      .build();
    const app = r.resource("app").register([zodTask, stdTask]).build();

    await using runtime = await run(app);
    expect(await runtime.runTask(zodTask, { count: 7 })).toBe(7);
    expect(await runtime.runTask(stdTask, { count: 8 })).toBe(8);
    expect(stdTask.inputSchema?.toJSONSchema?.()).toMatchObject({
      type: "object",
      required: ["count"],
    });
    await expect(
      runtime.runTask(stdTask, { count: "bad" as never }),
    ).rejects.toMatchObject({ id: errors.validationError.id });
  });

  it("prefers callable .parse() over ~standard in check() for mixed plain schemas", () => {
    const mixedSchema = {
      parse: () => 123,
      "~standard": {
        version: 1 as const,
        vendor: "mixed-test",
        validate: () => ({ value: "text" }),
      },
    };

    expect(check("anything", mixedSchema)).toBe(123);
  });
});
