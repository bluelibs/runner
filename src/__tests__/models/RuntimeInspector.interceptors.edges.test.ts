import { r, resources, run } from "../../index";
import { RuntimeInspector } from "../../models/runtime-inspector/RuntimeInspector";
import { InterceptorRegistry } from "../../models/middleware/InterceptorRegistry";
import {
  makeOwnerAwareEventManager,
  makeOwnerAwareTaskRunner,
} from "../../models/dependency-processor/ownerAwareProxies";
import { createTestFixture } from "../test-utils";

describe("RuntimeInspector.interceptors() edge cases", () => {
  it("returns fresh snapshots before lock, handles unowned entries, and clears on dispose", () => {
    const fixture = createTestFixture();
    const { store, eventManager } = fixture;
    const taskRunner = fixture.createTaskRunner();
    store.setTaskRunner(taskRunner);
    const inspector = new RuntimeInspector(store);

    const task = r
      .task("directTask")
      .run(async () => "ok")
      .build();
    const uninterceptedTask = r
      .task("uninterceptedTask")
      .run(async () => "plain")
      .build();
    const anonymousLocal = (
      () => async (next: any, input: any) =>
        next(input)
    )();
    store.tasks.set(uninterceptedTask.id, {
      task: uninterceptedTask,
      computedDependencies: {},
      isInitialized: false,
    });
    store.tasks.set(task.id, {
      task,
      computedDependencies: {},
      isInitialized: false,
      interceptors: [
        {
          interceptor: anonymousLocal,
        },
        {
          interceptor: async function customOwner(next, input) {
            return next(input);
          },
          ownerResourceId: "external-owner",
        },
      ],
    });

    taskRunner.intercept(async (next, input) => next(input));
    eventManager.intercept(async (next, event) => next(event));
    eventManager.interceptHook(async (next, hook, event) => next(hook, event));

    const preLockFirst = inspector.interceptors();
    const preLockSecond = inspector.interceptors();
    expect(preLockFirst).not.toBe(preLockSecond);
    expect(preLockFirst.globalTasks).toEqual([
      {
        order: 0,
        source: "taskRunner",
        ownerResourceId: undefined,
        name: undefined,
        filtered: false,
      },
    ]);
    expect(preLockFirst.perTask).toEqual([
      {
        taskId: "directTask",
        order: 0,
        ownerResourceId: undefined,
        name: undefined,
      },
      {
        taskId: "directTask",
        order: 1,
        ownerResourceId: "external-owner",
        name: "customOwner",
      },
    ]);
    expect(preLockFirst.eventEmissions).toHaveLength(1);
    expect(preLockFirst.hookExecutions).toHaveLength(1);

    eventManager.dispose();
    const afterDispose = inspector.interceptors();
    expect(afterDispose.eventEmissions).toEqual([]);
    expect(afterDispose.hookExecutions).toEqual([]);
  });

  it("isolates runtime interceptor snapshots across parallel run() containers", async () => {
    const withInterceptor = r
      .resource("withInterceptor")
      .dependencies({ taskRunner: resources.taskRunner })
      .init(async (_config, { taskRunner }) => {
        taskRunner.intercept(async function onlyInFirst(next, input) {
          return next(input);
        });
      })
      .build();

    const appWith = r.resource("app").register([withInterceptor]).build();
    const appWithout = r.resource("app").build();

    await using first = await run(appWith, { shutdownHooks: false });
    await using second = await run(appWithout, { shutdownHooks: false });

    expect(first.inspect().interceptors().globalTasks).toHaveLength(1);
    expect(second.inspect().interceptors().globalTasks).toEqual([]);
  });

  it("locks middlewareManager before caching the interceptor snapshot", async () => {
    const app = r
      .resource("app")
      .dependencies({ middlewareManager: resources.middlewareManager })
      .init(async (_config, { middlewareManager }) => middlewareManager)
      .build();

    await using runtime = await run(app, { shutdownHooks: false });
    const middlewareManager = runtime.store.getMiddlewareManager();
    const first = runtime.inspect().interceptors();

    expect(middlewareManager.isLocked).toBe(true);
    expect(() =>
      middlewareManager.intercept("task", async (next, input) => next(input)),
    ).toThrow(/locked/i);
    expect(runtime.inspect().interceptors()).toBe(first);
  });

  it("leaves non-object or non-owned taskRunner/eventManager values unwrapped", () => {
    const plain = { intercept: () => undefined };
    expect(makeOwnerAwareTaskRunner(null, "app.r")).toBeNull();
    expect(makeOwnerAwareTaskRunner(plain, "app.r")).toBe(plain);
    expect(makeOwnerAwareEventManager(undefined, "app.r")).toBeUndefined();
    expect(makeOwnerAwareEventManager(plain, "app.r")).toBe(plain);

    const registry = new InterceptorRegistry();
    registry.addTaskMiddlewareInterceptor("rawTaskMw", async (next, input) =>
      next(input),
    );
    registry.addResourceMiddlewareInterceptor("rawResMw", async (next, input) =>
      next(input),
    );
    expect(registry.getInspectionSnapshot().perTaskMiddleware).toEqual([
      {
        middlewareId: "rawTaskMw",
        order: 0,
        ownerResourceId: undefined,
        name: undefined,
      },
    ]);
    expect(registry.getInspectionSnapshot().perResourceMiddleware).toEqual([
      {
        middlewareId: "rawResMw",
        order: 0,
        ownerResourceId: undefined,
        name: undefined,
      },
    ]);
  });
});
