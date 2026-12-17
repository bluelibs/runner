import { r, resources, run } from "../../index";
import { runtimeSource } from "../../types/runtimeSource";

describe("RuntimeInspector.interceptors()", () => {
  it("reports all runtime interceptor surfaces with canonical owners, names, and order", async () => {
    const ping = r.event<string>("ping").build();
    const auditMw = r.middleware
      .task("audit")
      .run(async ({ task, next }) => next(task.input))
      .build();
    const guardMw = r.middleware
      .task("guard")
      .run(async ({ task, next }) => next(task.input))
      .build();
    const resMw = r.middleware
      .resource("resAudit")
      .run(async ({ next }) => next())
      .build();
    const alpha = r
      .task("alpha")
      .middleware([auditMw, guardMw])
      .run(async () => "a")
      .build();
    const beta = r
      .task("beta")
      .run(async () => "b")
      .build();

    const observer = r
      .resource("observer")
      .dependencies({
        alpha,
        beta,
        taskRunner: resources.taskRunner,
        eventManager: resources.eventManager,
        middlewareManager: resources.middlewareManager,
      })
      .init(async (_config, deps) => {
        expect(deps.eventManager.isLocked).toBe(false);
        expect(typeof deps.taskRunner.run).toBe("function");

        deps.taskRunner.intercept(async function traceAllTasks(next, input) {
          return next(input);
        });
        deps.taskRunner.intercept(async (next, input) => next(input), {
          when: (task) => task.id.endsWith("alpha"),
        });
        deps.middlewareManager.intercept(
          "task",
          async function wrapTaskMw(next, input) {
            return next(input);
          },
        );
        deps.middlewareManager.intercept(
          "resource",
          async function wrapResourceMw(next, input) {
            return next(input);
          },
        );
        deps.middlewareManager.interceptMiddleware(
          guardMw,
          async function interceptGuard(next, input) {
            return next(input);
          },
        );
        deps.middlewareManager.interceptMiddleware(
          auditMw,
          async (next, input) => next(input),
        );
        deps.middlewareManager.interceptMiddleware(
          auditMw,
          async function secondAudit(next, input) {
            return next(input);
          },
        );
        deps.middlewareManager.interceptMiddleware(
          resMw,
          async function interceptResMw(next, input) {
            return next(input);
          },
        );
        deps.beta.intercept(async (next, input) => next(input));
        deps.alpha.intercept(async function localFirst(next, input) {
          return next(input);
        });
        deps.alpha.intercept(async (next, input) => next(input));
        deps.eventManager.intercept(async function traceEmissions(next, event) {
          return next(event);
        });
        deps.eventManager.intercept(async (next, event) => next(event));
        deps.eventManager.interceptHook(
          async function traceHooks(next, hook, event) {
            return next(hook, event);
          },
        );
        deps.eventManager.interceptHook(async (next, hook, event) =>
          next(hook, event),
        );

        await deps.taskRunner.run(beta);
        await deps.eventManager.emit(
          ping,
          "boot",
          runtimeSource.resource("app.observer"),
        );
        return "ready";
      })
      .build();

    const app = r
      .resource("app")
      .register([ping, auditMw, guardMw, resMw, alpha, beta, observer])
      .build();

    await using runtime = await run(app, { shutdownHooks: false });
    const inspector = runtime.inspect();
    const first = inspector.interceptors();
    const second = inspector.interceptors();

    expect(first).toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.globalTasks)).toBe(true);
    expect(Reflect.set(first, "globalTasks", [])).toBe(false);

    expect(first).toEqual({
      globalTasks: [
        {
          order: 0,
          source: "taskRunner",
          ownerResourceId: "app.observer",
          name: "traceAllTasks",
          filtered: false,
        },
        {
          order: 1,
          source: "taskRunner",
          ownerResourceId: "app.observer",
          name: undefined,
          filtered: true,
        },
        {
          order: 2,
          source: "middlewareManager",
          ownerResourceId: "app.observer",
          name: "wrapTaskMw",
          filtered: false,
        },
      ],
      globalResources: [
        {
          order: 0,
          ownerResourceId: "app.observer",
          name: "wrapResourceMw",
        },
      ],
      perTask: [
        {
          taskId: "app.tasks.alpha",
          order: 0,
          ownerResourceId: "app.observer",
          name: "localFirst",
        },
        {
          taskId: "app.tasks.alpha",
          order: 1,
          ownerResourceId: "app.observer",
          name: undefined,
        },
        {
          taskId: "app.tasks.beta",
          order: 0,
          ownerResourceId: "app.observer",
          name: undefined,
        },
      ],
      perTaskMiddleware: [
        {
          middlewareId: "app.middleware.task.audit",
          order: 0,
          ownerResourceId: "app.observer",
          name: undefined,
        },
        {
          middlewareId: "app.middleware.task.audit",
          order: 1,
          ownerResourceId: "app.observer",
          name: "secondAudit",
        },
        {
          middlewareId: "app.middleware.task.guard",
          order: 0,
          ownerResourceId: "app.observer",
          name: "interceptGuard",
        },
      ],
      perResourceMiddleware: [
        {
          middlewareId: "app.middleware.resource.resAudit",
          order: 0,
          ownerResourceId: "app.observer",
          name: "interceptResMw",
        },
      ],
      eventEmissions: [
        {
          order: 0,
          ownerResourceId: "app.observer",
          name: "traceEmissions",
        },
        {
          order: 1,
          ownerResourceId: "app.observer",
          name: undefined,
        },
      ],
      hookExecutions: [
        {
          order: 0,
          ownerResourceId: "app.observer",
          name: "traceHooks",
        },
        {
          order: 1,
          ownerResourceId: "app.observer",
          name: undefined,
        },
      ],
    });
  });
});
