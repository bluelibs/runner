import { check, Match, middleware, r, resources, run } from "../../../..";
import { genericError } from "../../../../errors";
import type {
  CacheHitEnvelope,
  CacheProvider,
} from "../../../../globals/middleware/cache/shared";

function createExternalCache(initialValue: unknown) {
  let entry: CacheHitEnvelope = { value: initialValue };
  const getEntry = jest.fn(() => entry);
  const set = jest.fn((_key: string, value: unknown) => {
    entry = { value };
  });
  const invalidateKeys = jest.fn(() => 0);
  const providerFactory: CacheProvider = async () => ({
    get: () => entry.value,
    getEntry,
    set,
    clear() {},
    invalidateKeys,
    invalidateRefs: () => 0,
  });
  const provider = r
    .resource("external-cache")
    .init(async () => providerFactory)
    .build();

  return {
    resource: resources.cache.with({ provider }),
    getEntry,
    set,
    invalidateKeys,
    replace: (value: unknown) => {
      entry = { value };
    },
  };
}

describe("cached task result validation", () => {
  it.each([
    { name: "compiled pattern", schema: Match.compile(Number) },
    { name: "native token", schema: Match.Integer },
    { name: "native pattern helper", schema: Match.Range({ min: 0 }) },
  ])("recomputes invalid external $name results", async ({ schema }) => {
    const cache = createExternalCache("invalid");
    const execute = jest.fn(async () => 7);
    const task = r
      .task("cached")
      .resultSchema(schema)
      .middleware([
        middleware.task.cache.with({ keyBuilder: () => "shared-key" }),
      ])
      .run(execute)
      .build();
    const runtime = await run(
      r
        .resource("app")
        .register([task, middleware.task.cache, cache.resource])
        .build(),
    );
    try {
      await expect(runtime.runTask(task)).resolves.toBe(7);
      await expect(runtime.runTask(task)).resolves.toBe(7);
      expect(cache.set).toHaveBeenCalledWith("shared-key", 7, { refs: [] });
      expect(cache.invalidateKeys).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.dispose();
    }
  });

  it("uses a separate validator with a shape-changing, opaque result parser", async () => {
    const cache = createExternalCache({ count: 6 });
    const parse = jest.fn((value: unknown) => ({
      count: check(value, String).length,
    }));
    const execute = jest.fn(async () => "fresh");
    const validateCachedResult = jest.fn(async (value: unknown) =>
      Match.test(value, { count: Match.PositiveInteger }),
    );
    const task = r
      .task("cached")
      .resultSchema({ parse })
      .middleware([middleware.task.cache.with({ validateCachedResult })])
      .run(execute)
      .build();
    const runtime = await run(
      r
        .resource("app")
        .register([task, middleware.task.cache, cache.resource])
        .build(),
    );
    try {
      await expect(runtime.runTask(task)).resolves.toEqual({ count: 6 });
      expect(parse).not.toHaveBeenCalled();

      cache.replace({ count: "invalid" });
      await expect(runtime.runTask(task)).resolves.toEqual({ count: 5 });

      validateCachedResult.mockRejectedValueOnce(
        genericError.new({ message: "stored result validation failed" }),
      );
      await expect(runtime.runTask(task)).resolves.toEqual({ count: 5 });
      await expect(runtime.runTask(task)).resolves.toEqual({ count: 5 });

      expect(parse.mock.calls).toEqual([["fresh"], ["fresh"]]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(cache.invalidateKeys).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it("bypasses external caching for an opaque parser without a stored-output validator", async () => {
    const cache = createExternalCache(10);
    const parse = jest.fn((value: unknown) => check(value, Number) + 1);
    const execute = jest.fn(async () => 5);
    const task = r
      .task("cached")
      .resultSchema({ parse })
      .middleware([middleware.task.cache])
      .run(execute)
      .build();
    const runtime = await run(
      r
        .resource("app")
        .register([task, middleware.task.cache, cache.resource])
        .build(),
    );
    try {
      await expect(runtime.runTask(task)).resolves.toBe(6);
      await expect(runtime.runTask(task)).resolves.toBe(6);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(parse.mock.calls).toEqual([[5], [5]]);
      expect(cache.getEntry).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps the built-in cache result unchanged for opaque parsers", async () => {
    const parse = jest.fn((value: unknown) => check(value, Number) + 1);
    const execute = jest.fn(async () => 5);
    const validateCachedResult = jest.fn(() => false);
    const task = r
      .task("cached")
      .resultSchema({ parse })
      .middleware([middleware.task.cache.with({ validateCachedResult })])
      .run(execute)
      .build();
    const runtime = await run(
      r
        .resource("app")
        .register([task, middleware.task.cache, resources.cache])
        .build(),
    );
    try {
      await expect(runtime.runTask(task)).resolves.toBe(6);
      await expect(runtime.runTask(task)).resolves.toBe(6);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(parse.mock.calls).toEqual([[5]]);
      expect(validateCachedResult).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it("preserves external hits when no result schema or predicate is configured", async () => {
    const cache = createExternalCache(undefined);
    const execute = jest.fn(async () => "fresh");
    const task = r
      .task("cached")
      .middleware([middleware.task.cache])
      .run(execute)
      .build();
    const runtime = await run(
      r
        .resource("app")
        .register([task, middleware.task.cache, cache.resource])
        .build(),
    );
    try {
      await expect(runtime.runTask(task)).resolves.toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
});
