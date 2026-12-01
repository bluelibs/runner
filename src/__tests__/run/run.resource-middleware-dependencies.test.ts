import { r, run } from "../../index";
import { circularDependencyError } from "../../errors";
import { ResourceLifecycleMode } from "../../types/runner";

describe("resource middleware dependency readiness", () => {
  it.each([
    { lifecycleMode: ResourceLifecycleMode.Sequential, lazy: false },
    { lifecycleMode: ResourceLifecycleMode.Sequential, lazy: true },
    { lifecycleMode: ResourceLifecycleMode.Parallel, lazy: false },
    { lifecycleMode: ResourceLifecycleMode.Parallel, lazy: true },
  ])(
    "prepares subtree middleware before dependent resources in $lifecycleMode lazy=$lazy",
    async (options) => {
      const order: string[] = [];
      const policySource = r
        .resource("policy-source")
        .init(async () => {
          await Promise.resolve();
          order.push("source");
          return "policy";
        })
        .build();
      const policyMiddleware = r.middleware
        .resource("policy")
        .dependencies({ policySource })
        .run(async ({ next }, { policySource }) => {
          order.push(policySource);
          return next();
        })
        .build();
      const scoped = r.tag("scoped").build();
      const guarded = r
        .resource("guarded")
        .tags([scoped])
        .init(async () => {
          order.push("guarded");
          return "guarded";
        })
        .build();
      const outerMiddleware = r.middleware
        .resource("outer")
        .dependencies({ guarded })
        .run(async ({ next }, { guarded }) => {
          order.push(`outer:${guarded}`);
          return next();
        })
        .build();
      const app = r
        .resource("app")
        .register([
          outerMiddleware,
          policyMiddleware,
          scoped,
          guarded,
          policySource,
        ])
        .subtree({
          resources: {
            middleware: [
              {
                use: policyMiddleware,
                when: (target) =>
                  target.tags.some(
                    (tag: { id: string }) => tag.id === scoped.id,
                  ),
              },
            ],
          },
        })
        .middleware([outerMiddleware])
        .build();

      const runtime = await run(app, options);
      try {
        expect(order).toEqual(["source", "policy", "guarded", "outer:guarded"]);
      } finally {
        await runtime.dispose();
      }
    },
  );

  it("reports a resource middleware cycle before running initialization", async () => {
    const initialize = jest.fn(async () => "source");
    const scoped = r.tag("scoped").build();
    const source = r
      .resource("policy-source")
      .tags([scoped])
      .init(initialize)
      .build();
    const middleware = r.middleware
      .resource("policy")
      .dependencies({ source })
      .run(async ({ next }) => next())
      .build();
    const app = r
      .resource("app")
      .register([middleware, scoped, source])
      .subtree({
        resources: {
          middleware: [
            {
              use: middleware,
              when: (target) =>
                target.tags.some((tag: { id: string }) => tag.id === scoped.id),
            },
          ],
        },
      })
      .build();

    const startup = run(app);
    await expect(startup).rejects.toThrow(
      "app.middleware.resource.policy -> app.policy-source -> app.middleware.resource.policy",
    );
    const error = await startup.catch((failure: unknown) => failure);
    expect(circularDependencyError.is(error)).toBe(true);
    expect(initialize).not.toHaveBeenCalled();
  });
});
