import { ExecutionStatus, type Execution } from "../../../durable/core/types";
import { RedisStore } from "../../../durable/store/RedisStore";
import { ownershipRedisClient } from "../../../durable/store/RedisStore.ownership";
import {
  serializer,
  setupRedisStoreMock,
} from "../helpers/RedisStore.mock.helpers";

const harness = setupRedisStoreMock();

describe("durable: RedisStore timer efficiency and EVALSHA (mock)", () => {
  it("uses evalsha when available, caches SHAs, handles NOSCRIPT and cache eviction", async () => {
    const baseEval = jest.fn(async () => "from-eval");
    const evalsha = jest
      .fn()
      .mockRejectedValueOnce(new Error("NOSCRIPT No matching script"))
      .mockResolvedValueOnce("from-evalsha")
      .mockRejectedValueOnce(new Error("ECONNRESET"));

    const client = ownershipRedisClient(
      {
        set: jest.fn(),
        get: jest.fn(),
        sscan: jest.fn(),
        sadd: jest.fn(),
        srem: jest.fn(),
        pipeline: jest.fn(),
        hset: jest.fn(),
        hget: jest.fn(),
        hdel: jest.fn(),
        hgetall: jest.fn(),
        zadd: jest.fn(),
        zrangebyscore: jest.fn(),
        zrem: jest.fn(),
        eval: baseEval,
        evalsha,
        quit: jest.fn(),
      },
      () => undefined,
      (id) => `lock:${id}`,
    );

    await expect(client.eval("return 1", 0)).resolves.toBe("from-eval");
    await expect(client.eval("return 1", 0)).resolves.toBe("from-evalsha");
    await expect(client.eval("return 1", 0)).rejects.toThrow("ECONNRESET");
    expect(evalsha).toHaveBeenCalledTimes(3);
    expect(evalsha.mock.calls[0]?.[0]).toBe(evalsha.mock.calls[1]?.[0]);

    // Exercise MAX_SCRIPT_SHA_CACHE eviction past 256 distinct scripts.
    evalsha.mockResolvedValue("ok");
    for (let i = 0; i < 260; i++) {
      await expect(client.eval(`return ${i}`, 0)).resolves.toBe("ok");
    }
  });

  it("supports EVALSHA under execution ownership", async () => {
    const evalsha = jest.fn(async () => "owned-ok");
    const client = ownershipRedisClient(
      {
        set: jest.fn(),
        get: jest.fn(),
        sscan: jest.fn(),
        sadd: jest.fn(),
        srem: jest.fn(),
        pipeline: jest.fn(),
        hset: jest.fn(),
        hget: jest.fn(),
        hdel: jest.fn(),
        hgetall: jest.fn(),
        zadd: jest.fn(),
        zrangebyscore: jest.fn(),
        zrem: jest.fn(),
        eval: jest.fn(),
        evalsha,
        quit: jest.fn(),
      },
      () => ({
        executionId: "e1",
        lockId: "l1",
        onLost: () => {
          throw new Error("lost");
        },
      }),
      (id) => `lock:${id}`,
    );

    await expect(client.eval("return 1", 1, "k1", "a1")).resolves.toBe(
      "owned-ok",
    );
    expect(evalsha).toHaveBeenCalledWith(
      expect.any(String),
      2,
      "k1",
      "lock:e1",
      "a1",
      "l1",
    );
  });

  it("commits sleep timers atomically and handles stale steps, CAS retries, and invalid responses", async () => {
    const { redisMock, store } = harness;
    const now = new Date("2026-01-01T00:00:00.000Z");
    const mockPipeline = (results: Array<[unknown, unknown]> | null) => {
      redisMock.pipeline.mockReturnValueOnce({
        get: jest.fn().mockReturnThis(),
        hget: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue(results),
      });
    };

    mockPipeline(null);
    await expect(
      store.commitSleepTimer({
        executionId: "e1",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).rejects.toThrow(
      "Unexpected Redis commitSleepTimer pipeline response shape",
    );

    mockPipeline([[null, null]]);
    await expect(
      store.commitSleepTimer({
        executionId: "e1",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).rejects.toThrow(
      "Unexpected Redis commitSleepTimer pipeline response shape",
    );

    mockPipeline([
      [null, null],
      [null, null],
    ]);
    await expect(
      store.commitSleepTimer({
        executionId: "e1",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).resolves.toEqual({ completed: false, execution: null });

    mockPipeline([
      [
        null,
        serializer.stringify({
          executionId: "e1",
          stepId: "__sleep:0",
          result: { state: "sleeping", timerId: "other-timer" },
          completedAt: now,
        }),
      ],
      [null, null],
    ]);
    await expect(
      store.commitSleepTimer({
        executionId: "e1",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).resolves.toEqual({ completed: false, execution: null });

    const sleepingStepJson = serializer.stringify({
      executionId: "e1",
      stepId: "__sleep:0",
      result: { state: "sleeping", timerId: "t1", fireAtMs: now.getTime() },
      completedAt: now,
    });
    const sleepingExec: Execution = {
      id: "e1",
      workflowKey: "wf",
      input: undefined,
      status: ExecutionStatus.Sleeping,
      current: {
        kind: "sleep",
        stepId: "__sleep:0",
        startedAt: now,
        waitingFor: {
          type: "sleep",
          params: { fireAtMs: now.getTime(), timerId: "t1" },
        },
      },
      attempt: 2,
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now,
    };

    redisMock.eval.mockClear();
    mockPipeline([
      [null, sleepingStepJson],
      [null, serializer.stringify(sleepingExec)],
    ]);
    redisMock.eval.mockResolvedValueOnce(1 as never);

    const committed = await store.commitSleepTimer({
      executionId: "e1",
      stepId: "__sleep:0",
      timerId: "t1",
      completedAt: now,
    });
    expect(committed.completed).toBe(true);
    expect(committed.execution?.current).toBeUndefined();
    expect(redisMock.eval).toHaveBeenCalledTimes(1);

    // Missing execution still commits the step cleanly without clearing current.
    mockPipeline([
      [null, sleepingStepJson],
      [null, null],
    ]);
    redisMock.eval.mockResolvedValueOnce(1 as never);
    await expect(
      store.commitSleepTimer({
        executionId: "e2",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).resolves.toEqual({ completed: true, execution: null });

    // Concurrent step modification returns completed: false.
    mockPipeline([
      [null, sleepingStepJson],
      [null, null],
    ]);
    redisMock.eval.mockResolvedValueOnce(0 as never);
    await expect(
      store.commitSleepTimer({
        executionId: "e2",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).resolves.toEqual({ completed: false, execution: null });

    // Concurrent execution change (-1) retries and succeeds on next CAS attempt.
    mockPipeline([
      [null, sleepingStepJson],
      [null, serializer.stringify(sleepingExec)],
    ]);
    mockPipeline([
      [null, sleepingStepJson],
      [
        null,
        serializer.stringify({
          ...sleepingExec,
          status: ExecutionStatus.Running,
        }),
      ],
    ]);
    redisMock.eval
      .mockResolvedValueOnce(-1 as never)
      .mockResolvedValueOnce(1 as never);
    const retried = await store.commitSleepTimer({
      executionId: "e1",
      stepId: "__sleep:0",
      timerId: "t1",
      completedAt: now,
    });
    expect(retried.completed).toBe(true);
    expect(retried.execution?.status).toBe(ExecutionStatus.Running);

    // Unexpected eval shape fails fast.
    mockPipeline([
      [null, sleepingStepJson],
      [null, null],
    ]);
    redisMock.eval.mockResolvedValueOnce("bad-shape" as never);
    await expect(
      store.commitSleepTimer({
        executionId: "e1",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).rejects.toThrow("Unexpected Redis commitSleepTimer response shape");

    // Exhausting CAS retries fails fast with invariant error.
    for (let i = 0; i < 5; i += 1) {
      mockPipeline([
        [null, sleepingStepJson],
        [null, null],
      ]);
      redisMock.eval.mockResolvedValueOnce(-1 as never);
    }
    await expect(
      store.commitSleepTimer({
        executionId: "e1",
        stepId: "__sleep:0",
        timerId: "t1",
        completedAt: now,
      }),
    ).rejects.toThrow("Failed to atomically commit sleep timer 't1'");
  });

  it("batches ready-timer reads with HMGET and caps scanBatch at 250", async () => {
    const { redisMock, store } = harness;
    redisMock.eval.mockResolvedValueOnce([]);

    await expect(
      store.claimReadyTimers(
        new Date("2026-01-01T00:00:00.000Z"),
        100,
        "w1",
        5_000,
      ),
    ).resolves.toEqual([]);

    expect(redisMock.eval).toHaveBeenCalledWith(
      expect.stringContaining('"hmget"'),
      2,
      "durable:timers_schedule",
      "durable:timers",
      expect.any(String),
      expect.any(String),
      "100",
      "w1",
      "5000",
      "250",
      "durable:timer:claim:",
      "pending",
    );
    expect(redisMock.eval.mock.calls[0]?.[0]).toEqual(
      expect.stringContaining("table.sort(candidates, function(a, b)"),
    );
    expect(new RedisStore({ redis: redisMock })).toBeDefined();
  });
});
