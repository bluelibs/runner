import { Logger } from "../../../../models/Logger";
import { defineResource } from "../../../../index";
type DisposeDurableService =
  typeof import("../../../durable/core/DurableService").disposeDurableService;

describe("durable: postgresDurableResource (config-only)", () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  function mockRuntimeDeps() {
    const createRunnerDurableRuntime = jest.fn(async () => ({
      service: { cooldown: jest.fn(async () => {}) },
    }));
    const disposeDurableService = jest.fn<
      ReturnType<DisposeDurableService>,
      Parameters<DisposeDurableService>
    >(async () => {});
    const PostgresStore = jest.fn(function (
      this: { cfg: unknown },
      cfg: unknown,
    ) {
      this.cfg = cfg;
    });
    const RedisEventBus = jest.fn(function (
      this: { cfg: unknown },
      cfg: unknown,
    ) {
      this.cfg = cfg;
    });
    const MemoryEventBus = jest.fn(function (
      this: { cfg: unknown },
      cfg: unknown,
    ) {
      this.cfg = cfg;
    });
    const PostgresEventBus = jest.fn();
    const RedisStreamsQueue = jest.fn();
    const RabbitMQQueue = jest.fn(function (
      this: { cfg: unknown },
      cfg: unknown,
    ) {
      this.cfg = cfg;
    });

    jest.doMock("../../../durable/core/createRunnerDurableRuntime", () => ({
      createRunnerDurableRuntime,
    }));
    jest.doMock("../../../durable/core/DurableService", () => ({
      disposeDurableService,
    }));
    jest.doMock("../../../durable/store/PostgresStore", () => ({
      PostgresStore,
    }));
    jest.doMock("../../../durable/bus/RedisEventBus", () => ({
      RedisEventBus,
    }));
    jest.doMock("../../../durable/bus/MemoryEventBus", () => ({
      MemoryEventBus,
    }));
    jest.doMock("../../../durable/bus/PostgresEventBus", () => ({
      PostgresEventBus,
    }));
    jest.doMock("../../../durable/queue/RabbitMQQueue", () => ({
      RabbitMQQueue,
    }));
    jest.doMock("../../../durable/queue/RedisStreamsQueue", () => ({
      RedisStreamsQueue,
    }));

    let postgresDurableResource!: typeof import("../../../durable/resources/postgresDurableResource").postgresDurableResource;
    jest.isolateModules(() => {
      ({
        postgresDurableResource,
      } = require("../../../durable/resources/postgresDurableResource"));
    });
    return {
      postgresDurableResource,
      createRunnerDurableRuntime,
      disposeDurableService,
      PostgresStore,
      RedisEventBus,
      MemoryEventBus,
      PostgresEventBus,
      RabbitMQQueue,
      RedisStreamsQueue,
    };
  }

  it("configures RedisEventBus and RabbitMQQueue when provided, plus cooldown and dispose", async () => {
    const deps = mockRuntimeDeps();
    const customSer = defineResource({
      id: "pg-ser",
      init: async () => ({}) as never,
    });
    const selector = deps.postgresDurableResource.dependencies as unknown as (
      cfg: unknown,
    ) => Record<string, unknown>;
    expect(
      selector({ postgres: { connectionString: "pg://x" } }),
    ).toHaveProperty("serializer");
    expect(
      selector({
        postgres: { connectionString: "pg://x" },
        serializer: customSer,
      }).serializer,
    ).toBe(customSer);
    expect((deps.postgresDurableResource.context as () => unknown)()).toEqual({
      runtimeConfig: null,
    });

    const forked = deps.postgresDurableResource.fork("pg-wf");
    const resourceContext = { runtimeConfig: null };
    const durable = await forked.init!(
      {
        namespace: "pg-ns",
        postgres: {
          connectionString: "postgres://localhost/app",
          autoCreateTables: false,
        },
        store: { namespace: "store-ns" },
        redis: { url: "redis://localhost:6379" },
        eventBus: { prefix: "custom:bus:" },
        queue: {
          url: "amqp://localhost",
          consume: true,
          quorum: true,
          prefetch: 4,
          deadLetter: "postgres-workflow-dlq",
        },
      },
      {
        taskRunner: {} as never,
        eventManager: {} as never,
        runnerStore: {} as never,
        logger: new Logger({
          printThreshold: null,
          printStrategy: "pretty",
          bufferLogs: false,
        }),
        serializer: {} as never,
      },
      resourceContext as never,
    );

    expect(deps.PostgresStore).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: "postgres://localhost/app",
        autoCreateTables: false,
        namespace: "store-ns",
      }),
    );
    expect(deps.RedisEventBus).toHaveBeenCalledTimes(1);
    expect(deps.PostgresEventBus).not.toHaveBeenCalled();
    expect(deps.MemoryEventBus).not.toHaveBeenCalled();
    expect(deps.RabbitMQQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: expect.objectContaining({ deadLetter: "postgres-workflow-dlq" }),
      }),
    );
    expect(deps.createRunnerDurableRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ roles: { queueConsumer: true } }),
      expect.anything(),
    );

    await forked.cooldown!(
      durable,
      {} as never,
      {} as never,
      resourceContext as never,
    );
    await forked.dispose!(
      durable,
      {} as never,
      {} as never,
      resourceContext as never,
    );
    expect(deps.disposeDurableService).toHaveBeenCalledTimes(1);
  });

  it("wires a Redis Streams worker without connecting to either backend", async () => {
    const deps = mockRuntimeDeps();
    const forked = deps.postgresDurableResource.fork("pg-streams");
    await forked.init!(
      {
        postgres: { connectionString: "postgres://localhost/app" },
        queue: {
          transport: "redis-streams",
          url: "redis://localhost:6379",
          consume: true,
        },
      },
      {
        taskRunner: {} as never,
        eventManager: {} as never,
        runnerStore: {} as never,
        logger: undefined as never,
        serializer: {} as never,
      },
      { runtimeConfig: null },
    );

    expect(deps.RabbitMQQueue).not.toHaveBeenCalled();
    expect(deps.RedisStreamsQueue).toHaveBeenCalledWith(
      expect.objectContaining({ url: "redis://localhost:6379" }),
    );
    expect(deps.createRunnerDurableRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: deps.RedisStreamsQueue.mock.instances[0],
        roles: { queueConsumer: true },
      }),
      expect.anything(),
    );
  });

  it("defaults to a Postgres listener and slower receipt polling", async () => {
    const deps = mockRuntimeDeps();
    const forked = deps.postgresDurableResource.fork("pg-single");
    await forked.init!(
      {
        postgres: {
          pool: {} as never,
          poolConfig: { connectionString: "postgres://localhost/app" },
        },
        store: { namespace: "shared-workflows" },
        queue: { url: "amqp://localhost", enabled: false },
      },
      {
        taskRunner: {} as never,
        eventManager: {} as never,
        runnerStore: {} as never,
        logger: undefined as never,
        serializer: {} as never,
      },
      { runtimeConfig: null } as never,
    );

    expect(deps.PostgresEventBus).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "shared-workflows",
        poolConfig: { connectionString: "postgres://localhost/app" },
      }),
    );
    expect(deps.createRunnerDurableRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ wait: { defaultPollIntervalMs: 5000 } }),
      expect.anything(),
    );
    expect(deps.MemoryEventBus).not.toHaveBeenCalled();
    expect(deps.RedisEventBus).not.toHaveBeenCalled();
    expect(deps.RabbitMQQueue).not.toHaveBeenCalled();
    expect(deps.PostgresStore).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "shared-workflows" }),
    );

    await forked.cooldown!({} as never, {} as never, {} as never, {
      runtimeConfig: null,
    });
    await forked.dispose!({} as never, {} as never, {} as never, {
      runtimeConfig: null,
    });
    expect(deps.disposeDurableService).not.toHaveBeenCalled();
  });

  it.each([
    [{ pool: {} as never }, undefined],
    [
      { connectionString: "postgres://localhost/app" },
      { postgres: false as const },
    ],
  ] as const)(
    "uses local notifications for %j with options %j",
    async (postgres, eventBus) => {
      const deps = mockRuntimeDeps();
      const forked = deps.postgresDurableResource.fork("pg-local");
      await forked.init!(
        { postgres, eventBus, wait: { defaultPollIntervalMs: 2000 } },
        {
          taskRunner: {} as never,
          eventManager: {} as never,
          runnerStore: {} as never,
          logger: undefined as never,
          serializer: {} as never,
        },
        { runtimeConfig: null },
      );

      expect(deps.PostgresEventBus).not.toHaveBeenCalled();
      expect(deps.MemoryEventBus).toHaveBeenCalledTimes(1);
      expect(deps.createRunnerDurableRuntime).toHaveBeenCalledWith(
        expect.objectContaining({ wait: { defaultPollIntervalMs: 2000 } }),
        expect.anything(),
      );
    },
  );
});
