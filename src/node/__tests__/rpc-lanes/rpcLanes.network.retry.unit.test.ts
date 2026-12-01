import { Readable } from "stream";
import type { RpcLaneRetryPolicy } from "../../../defs";
import { RemoteLaneTransportError } from "../../../remote-lanes/http/protocol";
import { resolveRpcLaneRetryPolicy } from "../../../remote-lanes/retry";
import { Serializer } from "../../../serializer";
import { runtimeSource } from "../../../types/runtimeSource";
import { applyNetworkModeRouting } from "../../rpc-lanes/rpcLanes.network";
import { RPC_LANES_RESOURCE_ID } from "../../rpc-lanes/rpcLanes.resource";
import { RPC_LANE_REQUEST_ID_HEADER } from "../../rpc-lanes/rpcLanes.replay";
import type { RpcLaneRequestOptions } from "../../../defs";

function transportError(
  code: string,
  extras?: { httpCode?: number },
): RemoteLaneTransportError {
  return new RemoteLaneTransportError(code, `${code} failure`, undefined, {
    httpCode: extras?.httpCode,
  });
}

function taskRouting(options: {
  communicator: { task: jest.Mock };
  retry?: RpcLaneRetryPolicy;
  replayProtection?: boolean;
}) {
  const lane = { id: "rpc-lanes-network-retry-task", policy: {} };
  const canonicalTaskId = "app.tasks.retry";
  const taskEntry = {
    task: {
      id: "retry",
      run: async (_input: unknown) => undefined,
    },
  };
  const context = {
    resolved: {
      taskLaneByTaskId: new Map([[canonicalTaskId, lane]]),
      eventLaneByEventId: new Map(),
      bindingsByLaneId: new Map([
        [
          lane.id,
          {
            lane,
            communicator: options.communicator,
            auth: options.replayProtection
              ? { secret: "test-receipts" }
              : undefined,
            replayProtection: options.replayProtection,
            asyncContextAllowList: undefined,
            retry: resolveRpcLaneRetryPolicy(options.retry),
          },
        ],
      ]),
      serveLaneIds: new Set<string>(),
    },
    dependencies: {
      store: {
        tasks: new Map([[canonicalTaskId, taskEntry]]),
        events: new Map(),
        asyncContexts: new Map(),
        findIdByDefinition: () => canonicalTaskId,
      },
      eventManager: { intercept: jest.fn() },
      serializer: new Serializer(),
    },
    resourceId: RPC_LANES_RESOURCE_ID,
  };

  applyNetworkModeRouting(context as never);
  return taskEntry.task.run as (
    input?: unknown,
    deps?: unknown,
    taskContext?: { signal?: AbortSignal },
  ) => Promise<unknown>;
}

function eventRouting(
  communicator: { event?: jest.Mock; eventWithResult?: jest.Mock },
  retry?: RpcLaneRetryPolicy,
) {
  const intercept = jest.fn();
  const lane = { id: "rpc-lanes-network-retry-event" };
  const context = {
    resolved: {
      taskLaneByTaskId: new Map(),
      eventLaneByEventId: new Map([["retry-event", lane]]),
      bindingsByLaneId: new Map([
        [
          lane.id,
          {
            lane,
            communicator,
            auth: undefined,
            asyncContextAllowList: undefined,
            retry: resolveRpcLaneRetryPolicy(retry),
          },
        ],
      ]),
      serveLaneIds: new Set<string>(),
    },
    dependencies: {
      store: {
        events: new Map(),
        asyncContexts: new Map(),
      },
      eventManager: { intercept },
      serializer: new Serializer(),
    },
    resourceId: RPC_LANES_RESOURCE_ID,
  };

  applyNetworkModeRouting(context as never);
  return intercept.mock.calls[0][0] as (
    next: (emission: unknown) => Promise<void>,
    emission: {
      id: string;
      data: unknown;
      signal: AbortSignal;
      source: unknown;
    },
  ) => Promise<void>;
}

function testEmission(data: unknown) {
  return {
    id: "retry-event",
    data,
    signal: new AbortController().signal,
    source: runtimeSource.task("rpc-lanes-network-retry.source"),
  };
}

describe("rpc-lanes network retry", () => {
  it("retains the overall budget for a non-replayable upload", async () => {
    jest.useFakeTimers();
    try {
      const task = jest.fn(async () => new Promise<never>(() => {}));
      const run = taskRouting({
        communicator: { task },
        retry: { maxAttempts: 3, totalTimeoutMs: 10 },
      });
      const outcome = run(Readable.from(["upload"])).catch(
        (error: unknown) => error,
      );
      await jest.advanceTimersByTimeAsync(10);
      await expect(outcome).resolves.toMatchObject({ code: "TIMEOUT" });
      expect(task).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("uses a single task attempt when retries are not configured", async () => {
    const failure = transportError("TIMEOUT");
    const task = jest.fn(async () => {
      throw failure;
    });
    const run = taskRouting({ communicator: { task } });

    await expect(run({ a: 1 })).rejects.toBe(failure);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it.each(["event", "eventWithResult"])(
    "uses a single %s attempt when retries are not configured",
    async (operation) => {
      const failure = transportError("NETWORK_ERROR");
      const emit = jest.fn(async () => {
        throw failure;
      });
      const intercept = eventRouting({ [operation]: emit });

      await expect(intercept(jest.fn(), testEmission({}))).rejects.toBe(
        failure,
      );
      expect(emit).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the signed ID across retries and creates a new ID for a new call", async () => {
    const seen: Array<RpcLaneRequestOptions | undefined> = [];
    const task = jest.fn(
      async (_id: string, _input: unknown, options?: RpcLaneRequestOptions) => {
        seen.push(options);
        if (seen.length === 1) throw transportError("TIMEOUT");
        return "received";
      },
    );
    const run = taskRouting({
      communicator: { task },
      replayProtection: true,
      retry: { maxAttempts: 2, delayMs: 0, totalTimeoutMs: 1_000 },
    });

    await expect(run({ a: 1 })).resolves.toBe("received");
    await expect(run({ a: 1 })).resolves.toBe("received");
    const headers = seen.map((options) => options?.headers);
    expect(headers[0]?.[RPC_LANE_REQUEST_ID_HEADER]).toMatch(
      /^\d+\.[0-9a-f-]+$/,
    );
    expect(headers[1]).toEqual(headers[0]);
    expect(headers[2]?.[RPC_LANE_REQUEST_ID_HEADER]).not.toBe(
      headers[0]?.[RPC_LANE_REQUEST_ID_HEADER],
    );
    expect(headers[2]?.authorization).not.toBe(headers[0]?.authorization);
  });

  it("retries task calls on retryable failures", async () => {
    const task = jest.fn(async () => {
      if (task.mock.calls.length < 3) {
        throw transportError("TIMEOUT");
      }
      return "recovered";
    });
    const run = taskRouting({
      communicator: { task },
      retry: { maxAttempts: 3, delayMs: 0 },
    });

    await expect(run({ a: 1 })).resolves.toBe("recovered");
    expect(task).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["octet-stream", () => Readable.from(["upload"])],
    [
      "multipart stream",
      () => ({
        file: {
          $runnerFile: "File",
          id: "upload",
          _node: { stream: Readable.from(["upload"]) },
        },
      }),
    ],
    [
      "multipart buffer",
      () => ({
        file: {
          $runnerFile: "File",
          id: "upload",
          _node: { buffer: Buffer.from("upload") },
        },
      }),
    ],
  ] as const)(
    "does not replay %s uploads after transport failure",
    async (_kind, input) => {
      const failure = transportError("NETWORK_ERROR");
      const communicator = {
        task: jest.fn(async function () {
          expect(this).toBe(communicator);
          throw failure;
        }),
      };
      const run = taskRouting({
        communicator,
        retry: { maxAttempts: 3, delayMs: 0 },
      });

      await expect(run(input())).rejects.toBe(failure);
      expect(communicator.task).toHaveBeenCalledTimes(1);
    },
  );

  it("gives up task calls after maxAttempts", async () => {
    const task = jest.fn(async () => {
      throw transportError("NETWORK_ERROR");
    });
    const run = taskRouting({
      communicator: { task },
      retry: { maxAttempts: 2, delayMs: 0 },
    });

    await expect(run({ a: 1 })).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("does not retry task calls on definitive failures", async () => {
    const task = jest.fn(async () => {
      throw transportError("HTTP_ERROR", { httpCode: 500 });
    });
    const run = taskRouting({ communicator: { task } });

    await expect(run({ a: 1 })).rejects.toMatchObject({ httpCode: 500 });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("does not retry task calls when the caller signal aborted", async () => {
    const task = jest.fn(async () => {
      throw transportError("TIMEOUT");
    });
    const run = taskRouting({
      communicator: { task },
      retry: { maxAttempts: 3, delayMs: 0 },
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      run({ a: 1 }, undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("retries eventWithResult calls on retryable failures", async () => {
    const eventWithResult = jest.fn(async () => {
      if (eventWithResult.mock.calls.length < 2) {
        throw transportError("NETWORK_ERROR");
      }
      return { updated: true };
    });
    const intercept = eventRouting(
      { eventWithResult },
      { maxAttempts: 3, delayMs: 0 },
    );
    const emission = testEmission({ hello: "world" });

    await intercept(jest.fn(), emission);

    expect(emission.data).toEqual({ updated: true });
    expect(eventWithResult).toHaveBeenCalledTimes(2);
  });

  it("retries fire-and-forget event calls on retryable failures", async () => {
    const event = jest.fn(async () => {
      if (event.mock.calls.length < 2) {
        throw transportError("NETWORK_ERROR");
      }
      return undefined;
    });
    const intercept = eventRouting({ event }, { maxAttempts: 3, delayMs: 0 });

    await intercept(jest.fn(), testEmission({ hello: "world" }));

    expect(event).toHaveBeenCalledTimes(2);
  });
});
