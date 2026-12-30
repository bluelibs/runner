import { errors, r, resources, run, type definitions } from "../../index";
import { defineResource } from "../../define";
import { EventManager, Logger, Store } from "../../models";

describe("run(app, { overrides })", () => {
  it("applies overrides while preserving canonical ids, root value, and root exports", async () => {
    const db = r
      .resource("db")
      .init(async () => ({ source: "real" }))
      .build();

    const secretTask = r
      .task("secretTask")
      .run(async () => "secret")
      .build();

    const getUser = r
      .task("getUser")
      .dependencies({ db })
      .run(async (_input, { db: activeDb }) => `from:${activeDb.source}`)
      .build();

    const app = r
      .resource("app")
      .register([db, secretTask, getUser])
      .isolate({ exports: [getUser] })
      .init(async () => ({ booted: true }))
      .build();

    const callerOverrides: definitions.OverridableElements[] = [
      r.override(db, async () => ({ source: "mock" })),
      null,
      undefined,
    ];

    await using runtime = await run(app, {
      overrides: callerOverrides,
    });

    // Preserves root value, canonical IDs, and root isolation exports.
    expect(runtime.value).toEqual({ booted: true });
    expect(await runtime.runTask(getUser)).toBe("from:mock");
    expect(runtime.store.findIdByDefinition(getUser)).toBe("app.tasks.getUser");
    expect(runtime.store.findIdByDefinition(db)).toBe("app.db");
    expect(runtime.inspect().explain(db).override?.declaredByResourceId).toBe(
      "app",
    );
    await expect(runtime.runTask(secretTask)).rejects.toThrow(/access/i);

    // Caller array is snapshotted and frozen on runOptions.
    callerOverrides.push(r.override(getUser, async () => "mutated"));
    expect(Object.isFrozen(runtime.runOptions.overrides)).toBe(true);
    expect(runtime.runOptions.overrides).toHaveLength(3);
  });

  it("supports overriding tasks, hooks, middleware, and the root resource itself", async () => {
    const pinged = r.event<string>("pinged").build();
    const seen: string[] = [];

    const onPing = r
      .hook("onPing")
      .on(pinged)
      .run(async (event) => {
        seen.push(`real:${event.data}`);
      })
      .build();

    const wrap = r.middleware
      .task("wrap")
      .run(async ({ task, next }) => `real(${await next(task.input)})`)
      .build();

    const greet = r
      .task("greet")
      .middleware([wrap])
      .run(async () => "hi")
      .build();

    const app = r
      .resource("app")
      .register([pinged, onPing, wrap, greet])
      .init(async () => "real-root")
      .build();

    await using runtime = await run(app, {
      overrides: [
        r.override(onPing, async (event) => {
          seen.push(`mock:${event.data}`);
        }),
        r.override(
          wrap,
          async ({ task, next }) => `mock(${await next(task.input)})`,
        ),
        r.override(greet, async () => "hello"),
        r.override(app, async () => "mock-root"),
      ],
    });

    expect(runtime.value).toBe("mock-root");
    expect(await runtime.runTask(greet)).toBe("mock(hello)");
    await runtime.emitEvent(pinged, "now");
    expect(seen).toEqual(["mock:now"]);
  });

  it("overriding a nested resource that declares its own overrides preserves canonical ownership", async () => {
    const leafTask = r
      .task("leafTask")
      .run(async () => "base-task")
      .build();

    const child = r
      .resource("child")
      .register([leafTask])
      .overrides([r.override(leafTask, async () => "child-overridden-task")])
      .init(async () => "real-child")
      .build();

    const app = r.resource("app").register([child]).build();

    await using runtime = await run(app, {
      overrides: [r.override(child, async () => "mock-child")],
    });

    expect(runtime.getResourceValue(child)).toBe("mock-child");
    expect(await runtime.runTask(leafTask)).toBe("child-overridden-task");
  });

  it("normalizes function-based register declarations on resource overrides", async () => {
    const child = r
      .task("child")
      .run(async () => "child")
      .build();

    type AppConfig = { enabled: boolean };
    const app = defineResource<AppConfig, Promise<string>, {}>({
      id: "app",
      register: (config) => (config.enabled ? [child] : []),
      init: async () => "base",
    });

    await using runtime = await run(app.with({ enabled: true }), {
      overrides: [r.override(app, async () => "overridden")],
    });

    expect(runtime.value).toBe("overridden");
    expect(Array.isArray(runtime.root.register)).toBe(true);
    expect(runtime.root.register).toHaveLength(1);
    expect(await runtime.runTask(child)).toBe("child");
  });

  it("follows mode-based override precedence and fails fast on duplicates outside test mode", async () => {
    const compute = r
      .task("compute")
      .run(async () => "base")
      .build();

    const child = r
      .resource("child")
      .register([compute])
      .overrides([r.override(compute, async () => "child")])
      .build();

    const app = r
      .resource("app")
      .register([child])
      .overrides([r.override(compute, async () => "app")])
      .build();

    await using testRuntime = await run(app, {
      mode: "test",
      overrides: [
        r.override(compute, async () => "run-first"),
        r.override(compute, async () => "run-last"),
      ],
    });
    expect(await testRuntime.runTask(compute)).toBe("run-last");

    const prodApp = r
      .resource("prodApp")
      .register([compute])
      .overrides([r.override(compute, async () => "app")])
      .build();

    await expect(
      run(prodApp, {
        mode: "prod",
        overrides: [r.override(compute, async () => "duplicate")],
      }),
    ).rejects.toMatchObject({ id: errors.overrideDuplicateTargetError.id });
  });

  it("fails fast on non-override, unregistered, or out-of-scope entries", async () => {
    const existing = r
      .task("existing")
      .run(async () => 1)
      .build();
    const missing = r
      .task("missing")
      .run(async () => 2)
      .build();
    const missingTaskMw = r.middleware
      .task("missingTaskMw")
      .run(async ({ task, next }) => next(task.input))
      .build();
    const missingResourceMw = r.middleware
      .resource("missingResourceMw")
      .run(async ({ next }) => next())
      .build();
    const app = r.resource("app").register([existing]).build();

    await expect(
      run(app, {
        overrides: [existing as never],
      }),
    ).rejects.toMatchObject({ id: errors.overrideDefinitionRequiredError.id });

    await expect(
      run(app, {
        overrides: [{} as never],
      }),
    ).rejects.toMatchObject({ id: errors.overrideDefinitionRequiredError.id });

    await expect(
      run(app, {
        overrides: [r.override(missing, async () => 99)],
      }),
    ).rejects.toMatchObject({ id: errors.overrideTargetNotRegisteredError.id });

    await expect(
      run(app, {
        overrides: [
          r.override(missingTaskMw, async ({ task, next }) => next(task.input)),
        ],
      }),
    ).rejects.toMatchObject({ id: errors.overrideTargetNotRegisteredError.id });

    await expect(
      run(app, {
        overrides: [r.override(missingResourceMw, async ({ next }) => next())],
      }),
    ).rejects.toMatchObject({ id: errors.overrideTargetNotRegisteredError.id });

    await expect(
      run(app, {
        overrides: [r.override(resources.logger, async () => ({}) as never)],
      }),
    ).rejects.toMatchObject({ id: errors.overrideOutOfScopeError.id });
  });

  it("handles Store.processOverrides safely when root is not initialized", () => {
    const eventManager = new EventManager();
    const logger = new Logger({
      printThreshold: null,
      printStrategy: "pretty",
      bufferLogs: false,
    });
    const store = new Store(eventManager, logger, () => {});

    expect(() => store.processOverrides()).not.toThrow();
  });
});
