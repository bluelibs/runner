import { z } from "zod";
import { errors } from "../../index";
import {
  formatStandardSchemaIssues,
  isStandardSchemaV1,
  toValidationSchemaFromStandard,
} from "../../tools/standardSchema";
import type { StandardSchemaV1 } from "../../types/standardSchema";

describe("standardSchema adapter utilities", () => {
  it("detects object and callable Standard Schema v1 values and rejects non-conforming inputs", () => {
    const objectSchema: StandardSchemaV1<string, string> = {
      "~standard": {
        version: 1,
        vendor: "valibot-like",
        validate: (value) =>
          typeof value === "string"
            ? { value }
            : { issues: [{ message: "Expected string" }] },
      },
    };

    const callableSchema = Object.assign((value: unknown) => value, {
      "~standard": {
        version: 1 as const,
        vendor: "arktype-like",
        validate: (value: unknown) => ({ value: String(value) }),
      },
    });

    expect(isStandardSchemaV1(objectSchema)).toBe(true);
    expect(isStandardSchemaV1(callableSchema)).toBe(true);

    expect(isStandardSchemaV1(null)).toBe(false);
    expect(isStandardSchemaV1(undefined)).toBe(false);
    expect(isStandardSchemaV1("string")).toBe(false);
    expect(isStandardSchemaV1({})).toBe(false);
    expect(isStandardSchemaV1({ "~standard": null })).toBe(false);
    expect(isStandardSchemaV1({ "~standard": "invalid" })).toBe(false);
    expect(
      isStandardSchemaV1({ "~standard": { version: 2, validate: () => ({}) } }),
    ).toBe(false);
    expect(
      isStandardSchemaV1({ "~standard": { version: 1, validate: "nope" } }),
    ).toBe(false);
  });

  it("formats Standard Schema issues with string, numeric, symbol, and segment paths", () => {
    const sym = Symbol("meta");

    expect(formatStandardSchemaIssues([])).toBe(
      "Standard Schema validation failed.",
    );
    expect(formatStandardSchemaIssues([{ message: "Invalid input" }])).toBe(
      "Invalid input",
    );
    expect(
      formatStandardSchemaIssues([{ message: "Empty path", path: [] }]),
    ).toBe("Empty path");
    expect(
      formatStandardSchemaIssues([
        {
          message: "Must be positive",
          path: ["items", 0, { key: "price" }, { key: sym }],
        },
        { message: "Missing email", path: [{ key: "email" }] },
      ]),
    ).toBe(
      "$.items[0].price[Symbol(meta)]: Must be positive; $.email: Missing email",
    );
  });

  it("preserves transforms, undefined values, and JSON Schema forwarding", () => {
    const zodEmail = z.object({
      email: z.string().trim().toLowerCase().email(),
    });
    const pureStandard: StandardSchemaV1<unknown, { email: string }> = {
      "~standard": zodEmail["~standard"],
    };

    const adapted = toValidationSchemaFromStandard(pureStandard, (message) =>
      errors.genericError.new({ message }),
    );

    expect(adapted.parse({ email: "  ADA@Example.COM " })).toEqual({
      email: "ada@example.com",
    });
    expect(adapted.toJSONSchema?.()).toMatchObject({
      type: "object",
      required: ["email"],
    });

    const undefinedSchema: StandardSchemaV1<unknown, undefined> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => ({ value: undefined }),
      },
    };
    const adaptedUndefined = toValidationSchemaFromStandard(
      undefinedSchema,
      (message) => errors.genericError.new({ message }),
    );
    expect(adaptedUndefined.parse("anything")).toBeUndefined();
    expect(adaptedUndefined.toJSONSchema).toBeUndefined();
  });

  it("fails fast and observes rejections when a Standard Schema validator returns a Promise or thenable", async () => {
    const asyncSchema: StandardSchemaV1<unknown, string> = {
      "~standard": {
        version: 1,
        vendor: "async-vendor",
        validate: async (value) => ({ value: String(value) }),
      },
    };

    const rejectingAsyncSchema: StandardSchemaV1<unknown, string> = {
      "~standard": {
        version: 1,
        vendor: "rejecting-async-vendor",
        validate: () => Promise.reject(new Error("async boom")),
      },
    };

    const fnThenableSchema: StandardSchemaV1<unknown, string> = {
      "~standard": {
        version: 1,
        vendor: "fn-thenable",
        validate: () =>
          Object.assign(() => {}, {
            then: () => {},
          }) as unknown as Promise<{ value: string }>,
      },
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      for (const schema of [
        asyncSchema,
        rejectingAsyncSchema,
        fnThenableSchema,
      ]) {
        const adapted = toValidationSchemaFromStandard(schema, (message) =>
          errors.genericError.new({ message }),
        );
        expect(() => adapted.parse("hello")).toThrow(
          /Async Standard Schema validators are not supported/i,
        );
      }

      // Yield to let Node's microtask rejection check flush.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("treats falsy runtime issue values as success", () => {
    const schema = {
      "~standard": {
        version: 1,
        vendor: "falsy-issues",
        validate: () => ({ value: "ok", issues: null }),
      },
    } as unknown as StandardSchemaV1<unknown, string>;

    const adapted = toValidationSchemaFromStandard(schema, (message) =>
      errors.genericError.new({ message }),
    );

    expect(adapted.parse("anything")).toBe("ok");
  });
});
