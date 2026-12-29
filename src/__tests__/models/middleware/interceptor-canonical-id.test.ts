import { r, resources, run } from "../../../index";

describe("middleware interceptor canonical-id lookup", () => {
  it("executes task middleware interceptors registered against authored middleware", async () => {
    const events: string[] = [];
    const audit = r.middleware
      .task("audit")
      .run(async ({ task, next }) => {
        events.push("middleware");
        return next(task.input);
      })
      .build();
    const work = r
      .task("work")
      .middleware([audit])
      .run(async () => {
        events.push("task");
        return "ok";
      })
      .build();
    const installer = r
      .resource("installer")
      .dependencies({ middlewareManager: resources.middlewareManager })
      .init(async (_config, { middlewareManager }) => {
        middlewareManager.interceptMiddleware(audit, async (next, input) => {
          events.push("interceptor:before");
          const output = await next(input);
          events.push("interceptor:after");
          return output;
        });
      })
      .build();
    const app = r.resource("app").register([audit, work, installer]).build();

    await using runtime = await run(app);

    expect(await runtime.runTask(work)).toBe("ok");
    expect(events).toEqual([
      "interceptor:before",
      "middleware",
      "task",
      "interceptor:after",
    ]);
  });

  it("executes resource middleware interceptors registered against authored middleware", async () => {
    const events: string[] = [];
    const audit = r.middleware
      .resource("resourceAudit")
      .run(async ({ next }) => {
        events.push("middleware");
        return next();
      })
      .build();
    const installer = r
      .resource("installer")
      .dependencies({ middlewareManager: resources.middlewareManager })
      .init(async (_config, { middlewareManager }) => {
        middlewareManager.interceptMiddleware(audit, async (next, input) => {
          events.push("interceptor:before");
          const output = await next(input);
          events.push("interceptor:after");
          return output;
        });
      })
      .build();
    const target = r
      .resource("target")
      .dependencies({ installer })
      .middleware([audit])
      .init(async () => {
        events.push("resource");
        return "ready";
      })
      .build();
    const app = r.resource("app").register([audit, installer, target]).build();

    await using runtime = await run(app);

    expect(runtime.getResourceValue(target)).toBe("ready");
    expect(events).toEqual([
      "interceptor:before",
      "middleware",
      "resource",
      "interceptor:after",
    ]);
  });
});
