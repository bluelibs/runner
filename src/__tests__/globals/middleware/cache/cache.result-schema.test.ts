import { check, Match, middleware, r, resources, run } from "../../../..";
import { genericError } from "../../../../errors";
import type {
  CacheHitEnvelope,
  CacheProvider,
} from "../../../../globals/middleware/cache/shared";

describe("cached task result validation", () => {
  it.each([false, true])(
    "recomputes invalid results even if eviction fails (%s)",
    async (failEviction) => {
      let entry: CacheHitEnvelope | undefined = { value: "invalid" };
      const invalidateKeys = jest.fn(async (_keys: readonly string[]) => {
        if (failEviction)
          throw genericError.new({ message: "eviction unavailable" });
        entry = undefined;
        return 1;
      });
      const provider = r
        .resource("external-cache")
        .init(
          async (): Promise<CacheProvider> => async () => ({
            get: () => entry?.value,
            getEntry: () => entry,
            set(valueKey, value) {
              expect(valueKey).toBe("shared-key");
              entry = { value };
            },
            clear() {},
            invalidateKeys,
            invalidateRefs: () => 0,
          }),
        )
        .build();
      const execute = jest.fn(async () => 7);
      const task = r
        .task("cached")
        .resultSchema({
          parse: (value: unknown) => Math.max(0, check(value, Match.Integer)),
        })
        .middleware([
          middleware.task.cache.with({ keyBuilder: () => "shared-key" }),
        ])
        .run(execute)
        .build();
      const runtime = await run(
        r
          .resource("app")
          .register([
            task,
            middleware.task.cache,
            resources.cache.with({ provider }),
          ])
          .build(),
      );
      try {
        await expect(runtime.runTask(task)).resolves.toBe(7);
        expect(invalidateKeys).toHaveBeenCalledWith(["shared-key"]);
        await expect(runtime.runTask(task)).resolves.toBe(7);
        entry = { value: -1 };
        await expect(runtime.runTask(task)).resolves.toBe(0);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        await runtime.dispose();
      }
    },
  );
});
