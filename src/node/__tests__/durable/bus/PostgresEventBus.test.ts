import { EventEmitter } from "node:events";
import { setTimeout } from "node:timers/promises";
import { Logger } from "../../../../models/Logger";
import { PostgresEventBus } from "../../../durable/bus/PostgresEventBus";
import { createPgPool } from "../../../durable/optionalDeps/pg";

jest.mock("../../../durable/optionalDeps/pg");

class TestClient extends EventEmitter {
  readonly query = jest.fn(async (_sql: string, _values?: unknown[]) => ({
    rows: [],
  }));
  readonly release = jest.fn();
}

const logger = new Logger({
  printThreshold: null,
  printStrategy: "pretty",
  bufferLogs: false,
});
const event = {
  type: "finished",
  payload: { private: true },
  timestamp: new Date(),
};

function setup(connectionString?: string) {
  const client = new TestClient();
  const pool = {
    connect: jest.fn(async () => client),
    on: jest.fn((_event: string, _listener: (error: Error) => void) => {}),
    query: jest.fn(async () => ({ rows: [] })),
    end: jest.fn(async () => {}),
  };
  jest.mocked(createPgPool).mockReturnValue(pool);
  const bus = new PostgresEventBus({
    namespace: "🤖".repeat(100),
    connectionString,
    poolConfig: { connectionString: "postgres://localhost/workflows", max: 50 },
    logger,
  });
  return { bus, client, pool };
}

it("multiplexes execution and command waiters on a private session and publishes only wake-up keys", async () => {
  const { bus, client, pool } = setup("postgres://localhost/override");
  try {
    await bus.init();
    const execution = jest.fn(async () => {});
    const command = jest.fn(async () => {});
    const control = jest.fn(async () => {});
    await bus.subscribe("execution:1", execution);
    await bus.subscribe("command:2", command);
    await bus.subscribe("control", control);
    const address = client.query.mock.calls[0][0].slice("LISTEN ".length);
    expect(address).toMatch(/^runner_wait_[a-f0-9]{48}$/);
    pool.on.mock.calls[0][1](new Error("idle connection lost"));
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(createPgPool).toHaveBeenCalledWith(
      expect.objectContaining({
        max: 1,
        connectionString: "postgres://localhost/override",
      }),
    );

    await bus.publish("execution:1", event);
    await bus.publish("command:2", event);
    await bus.publish("control", event);
    const [, [execSql, execArgs], [commandSql, commandArgs]] =
      client.query.mock.calls;
    expect(client.query).toHaveBeenCalledTimes(3);
    expect(execSql).toBe("SELECT pg_notify($1, $2)");
    expect(commandSql).toBe(execSql);
    expect(execArgs).toEqual([
      address,
      expect.stringMatching(/^[a-f0-9]{64}$/),
    ]);
    expect(commandArgs).not.toEqual(execArgs);
    expect(control).toHaveBeenCalledWith(event);

    client.emit("notification", { channel: "other", payload: execArgs![1] });
    client.emit("notification", { channel: address });
    client.emit("notification", { channel: address, payload: "control" });
    expect(execution).not.toHaveBeenCalled();
    expect(control).toHaveBeenCalledTimes(1);
    client.emit("notification", { channel: address, payload: execArgs![1] });
    expect(execution).toHaveBeenCalledWith(
      expect.objectContaining({ type: "wakeup", payload: null }),
    );
    expect(command).not.toHaveBeenCalled();
    await bus.unsubscribe("control");
    await bus.publish("control", event);
    expect(control).toHaveBeenCalledTimes(1);
    await bus.unsubscribe("command:2", command);
    client.emit("notification", { channel: address, payload: commandArgs![1] });
    expect(command).not.toHaveBeenCalled();
  } finally {
    await bus.dispose();
  }
  expect(client.release).toHaveBeenCalledWith(true);
  expect(client.listenerCount("notification")).toBe(0);
  expect(pool.end).toHaveBeenCalledTimes(1);
});

it("keeps local waiters working and reconnects when publishing times out without socket loss", async () => {
  const { bus, client, pool } = setup();
  try {
    await bus.init();
    const local = jest.fn(async () => {});
    await bus.subscribe("execution:1", local);
    client.query.mockRejectedValueOnce(new Error("Query read timeout"));
    const replacement = new TestClient();
    pool.connect.mockResolvedValueOnce(replacement);
    await expect(bus.publish("execution:1", event)).rejects.toThrow(
      "Query read timeout",
    );
    expect(local).toHaveBeenCalledTimes(1);

    await bus.publish("execution:1", event);
    expect(local).toHaveBeenCalledTimes(2);

    await setTimeout(1100);
    await bus.publish("execution:1", event);
    const [address, key] = replacement.query.mock.calls[1][1]!;
    replacement.emit("notification", { channel: address, payload: key });
    expect(local).toHaveBeenCalledTimes(3);
    expect(replacement.query.mock.calls[0]).toEqual(client.query.mock.calls[0]);
    expect(client.release).toHaveBeenCalledTimes(1);
  } finally {
    await bus.dispose();
  }
});

it("ignores a late failure from a publisher that lost its session", async () => {
  const { bus, client, pool } = setup();
  try {
    await bus.init();
    let failPublish!: (error: Error) => void;
    client.query.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failPublish = reject;
        }),
    );
    const stale = bus.publish("execution:1", event);
    const replacement = new TestClient();
    pool.connect.mockResolvedValueOnce(replacement);
    client.emit("error", new Error("connection lost"));

    await setTimeout(1100);
    await bus.publish("execution:1", event);
    failPublish(new Error("old connection failed"));
    await expect(stale).rejects.toThrow("old connection failed");
    await bus.publish("execution:1", event);

    expect(replacement.release).not.toHaveBeenCalled();
    expect(replacement.query).toHaveBeenCalledTimes(3);
    expect(client.release).toHaveBeenCalledTimes(1);
  } finally {
    await bus.dispose();
  }
});

it("keeps booting if LISTEN fails and cancels the pending reconnect on disposal", async () => {
  const { bus, client, pool } = setup();
  client.query.mockRejectedValueOnce(new Error("LISTEN failed"));
  await bus.init();
  expect(client.release).toHaveBeenCalledTimes(1);
  await bus.dispose();
  expect(pool.end).toHaveBeenCalledTimes(1);
  await setTimeout(1100);
  expect(pool.connect).toHaveBeenCalledTimes(1);
});

it("returns a connection acquired during shutdown and only closes the pool once", async () => {
  const { bus, client, pool } = setup();
  let acquire!: (client: TestClient) => void;
  pool.connect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        acquire = resolve;
      }),
  );
  const init = bus.init();
  const shutdown = bus.dispose();
  acquire(client);
  await Promise.all([init, shutdown]);
  await bus.dispose();
  expect(client.query).not.toHaveBeenCalled();
  expect(client.release).toHaveBeenCalledWith(true);
  expect(pool.end).toHaveBeenCalledTimes(1);
});

it("releases a session once when the socket closes during LISTEN", async () => {
  const { bus, client, pool } = setup();
  let failListen!: (error: Error) => void;
  client.query.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        failListen = reject;
      }),
  );
  const warning = jest
    .spyOn(logger, "warn")
    .mockRejectedValueOnce(new Error("logger unavailable"));
  try {
    const init = bus.init();
    await Promise.resolve();
    client.emit("end");
    failListen(new Error("socket closed"));
    await init;
    expect(warning).toHaveBeenCalledTimes(1);
  } finally {
    warning.mockRestore();
    await bus.dispose();
  }
  expect(client.release).toHaveBeenCalledTimes(1);
  expect(pool.end).toHaveBeenCalledTimes(1);
});

it("does not reuse a session if LISTEN settles during disposal", async () => {
  const { bus, client } = setup();
  let finishListen!: (result: { rows: never[] }) => void;
  client.query.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishListen = resolve;
      }),
  );
  const init = bus.init();
  await Promise.resolve();
  const shutdown = bus.dispose();
  finishListen({ rows: [] });
  await Promise.all([init, shutdown]);
  await bus.publish("execution:1", event);
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(client.release).toHaveBeenCalledTimes(1);
});
