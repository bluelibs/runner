import {
  AuditLogger,
  PollingManager,
  ScheduleManager,
  TaskRegistry,
} from "../../../../durable/core/managers";
import type { IDurableStore } from "../../../../durable/core/interfaces/store";
import { TimerType } from "../../../../durable/core/types";
import { MemoryStore } from "../../../../durable/store/MemoryStore";
import {
  captureScheduledTimeout,
  createBareStore,
} from "../../helpers/DurableService.unit.helpers";

function createPollingManager(
  store: IDurableStore,
  config: {
    pollIntervalMs?: number;
    concurrency?: number;
    claimTtlMs?: number;
  } = {},
) {
  const taskRegistry = new TaskRegistry();
  const auditLogger = new AuditLogger({}, store);
  const scheduleManager = new ScheduleManager(store, taskRegistry);

  return new PollingManager(
    "worker-1",
    { pollIntervalMs: 1, ...config },
    store,
    undefined,
    3,
    undefined,
    taskRegistry,
    auditLogger,
    scheduleManager,
    {
      processExecution: jest.fn(async () => {}),
      kickoffExecution: jest.fn(async () => {}),
    },
  );
}

describe("durable: PollingManager backpressure helpers (unit)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("skips claiming when all polling slots are already in flight", async () => {
    const store = new MemoryStore();
    const manager = createPollingManager(store, { concurrency: 1 });
    const claimReadyTimersSpy = jest.spyOn(store, "claimReadyTimers");
    (
      manager as unknown as { inFlightTimers: Set<Promise<void>> }
    ).inFlightTimers.add(Promise.resolve());

    await (
      manager as unknown as {
        fillAvailableTimerSlots: () => Promise<void>;
      }
    ).fillAvailableTimerSlots();

    expect(claimReadyTimersSpy).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    "refills immediately only when the previous claim filled %i slots",
    async (concurrency) => {
      jest.useFakeTimers();
      const store = new MemoryStore();
      const manager = createPollingManager(store, {
        concurrency,
        pollIntervalMs: 100,
      });
      const claim = jest
        .spyOn(store, "claimReadyTimers")
        .mockResolvedValueOnce([
          { id: "r1", type: "retry", status: "pending", fireAt: new Date() },
        ])
        .mockResolvedValue([]);

      try {
        manager.start();
        await jest.advanceTimersByTimeAsync(0);
        expect(claim).toHaveBeenCalledTimes(concurrency === 1 ? 2 : 1);
        await jest.advanceTimersByTimeAsync(100);
        expect(claim).toHaveBeenCalledTimes(concurrency === 1 ? 3 : 2);
      } finally {
        await manager.stop();
        jest.useRealTimers();
      }
    },
  );

  it("does not read execution metadata for an unaudited signal timeout", async () => {
    const store = new MemoryStore();
    const manager = createPollingManager(store);
    const getExecution = jest.spyOn(store, "getExecution");
    const now = new Date();

    await store.saveStepResult({
      executionId: "execution",
      stepId: "approval:wait",
      result: { state: "waiting", signalId: "approval" },
      completedAt: now,
    });
    await manager.handleTimer({
      id: "approval:timeout",
      type: TimerType.SignalTimeout,
      executionId: "execution",
      stepId: "approval:wait",
      status: "pending",
      fireAt: now,
    });

    // The wait still needs a read to clear its suspended current position.
    expect(getExecution).toHaveBeenCalledTimes(1);
    await expect(
      store.getStepResult("execution", "approval:wait"),
    ).resolves.toMatchObject({
      result: { state: "timed_out", signalId: "approval" },
    });
  });

  it("fails fast when bounded claim-ready polling is unavailable", () => {
    const store = createBareStore(new MemoryStore());
    Object.defineProperty(store, "claimReadyTimers", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    expect(() => createPollingManager(store).start()).toThrow(
      "store.claimReadyTimers()",
    );
  });

  it("consumes pre-requested wake-ups without scheduling a timer", async () => {
    const store = new MemoryStore();
    const manager = createPollingManager(store);

    (manager as unknown as { pollRequested: boolean }).pollRequested = true;

    await (
      manager as unknown as {
        waitForPollingWake: (intervalMs: number) => Promise<void>;
      }
    ).waitForPollingWake(1_000);

    expect(
      (manager as unknown as { pollRequested: boolean }).pollRequested,
    ).toBe(false);
  });

  it("ignores duplicate wait completions after the first wake-up wins", async () => {
    const store = new MemoryStore();
    const manager = createPollingManager(store);
    const scheduledTimeout = captureScheduledTimeout();

    try {
      const waitPromise = (
        manager as unknown as {
          waitForPollingWake: (intervalMs: number) => Promise<void>;
        }
      ).waitForPollingWake(1_000);
      const callback = scheduledTimeout.getScheduledCallback(
        "Expected polling wait callback to be scheduled",
      );

      callback();
      callback();

      await expect(waitPromise).resolves.toBeUndefined();
    } finally {
      scheduledTimeout.restore();
    }
  });

  it.each([
    [{ pollIntervalMs: 0 }, "timers.pollIntervalMs"],
    [{ pollIntervalMs: -1 }, "timers.pollIntervalMs"],
    [{ pollIntervalMs: 1.5 }, "timers.pollIntervalMs"],
    [{ pollIntervalMs: Number.NaN }, "timers.pollIntervalMs"],
    [{ concurrency: 0 }, "timers.concurrency"],
    [{ concurrency: -1 }, "timers.concurrency"],
    [{ concurrency: 1.5 }, "timers.concurrency"],
    [{ concurrency: Number.NaN }, "timers.concurrency"],
    [{ claimTtlMs: 0 }, "timers.claimTtlMs"],
    [{ claimTtlMs: -1 }, "timers.claimTtlMs"],
    [{ claimTtlMs: 1.5 }, "timers.claimTtlMs"],
    [{ claimTtlMs: Number.NaN }, "timers.claimTtlMs"],
  ])("fails fast for invalid polling config %j", (config, configName) => {
    const manager = createPollingManager(new MemoryStore(), config);

    expect(() => manager.start()).toThrow(configName);
  });

  it("coalesces single-slot completions under high concurrency and wakes on watermark", async () => {
    jest.useFakeTimers();
    const store = new MemoryStore();
    const manager = createPollingManager(store, {
      concurrency: 6,
      pollIntervalMs: 1_000,
    });
    const resolvers = new Map<string, () => void>();
    (
      manager as unknown as {
        handleClaimedTimer: (timer: { id: string }) => Promise<void>;
      }
    ).handleClaimedTimer = jest.fn(
      (timer) =>
        new Promise<void>((resolve) => {
          resolvers.set(timer.id, resolve);
        }),
    );

    const makeBatch = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${idx}`,
        type: "retry" as const,
        status: "pending" as const,
        fireAt: new Date(0),
      }));

    const claim = jest
      .spyOn(store, "claimReadyTimers")
      .mockResolvedValueOnce(makeBatch("b1", 6))
      .mockResolvedValueOnce(makeBatch("b2", 4))
      .mockResolvedValue([]);

    try {
      manager.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(1);

      // 1st and 2nd completions remain below ceil(6 / 2) = 3: arm coalesce timer once.
      resolvers.get("b1-0")!();
      await Promise.resolve();
      resolvers.get("b1-1")!();
      await Promise.resolve();
      expect(claim).toHaveBeenCalledTimes(1);

      // 3rd completion reaches watermark: clears coalesce timer and wakes via microtask.
      resolvers.get("b1-2")!();
      await Promise.resolve();
      // 4th completion in the same tick hits the already-scheduled microtask guard.
      resolvers.get("b1-3")!();
      await jest.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(2);
      expect(claim).toHaveBeenLastCalledWith(
        expect.any(Date),
        4,
        "worker-1",
        30_000,
      );

      // Complete one more timer (1 < 3) while 5 remain in flight so the coalesce timer fires after 5ms.
      resolvers.get("b1-4")!();
      await Promise.resolve();
      expect(claim).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(5);
      expect(claim).toHaveBeenCalledTimes(3);
    } finally {
      for (const resolve of resolvers.values()) {
        resolve();
      }
      await manager.stop();
      jest.useRealTimers();
    }
  });

  it("ignores pending microtask or coalesce wakes after cooldown", async () => {
    jest.useFakeTimers();
    const store = new MemoryStore();
    const manager = createPollingManager(store, {
      concurrency: 1,
      pollIntervalMs: 1_000,
    });
    let releaseFirst!: () => void;
    (
      manager as unknown as {
        handleClaimedTimer: () => Promise<void>;
      }
    ).handleClaimedTimer = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );

    const claim = jest
      .spyOn(store, "claimReadyTimers")
      .mockResolvedValueOnce([
        { id: "only", type: "retry", status: "pending", fireAt: new Date(0) },
      ]);

    try {
      manager.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(1);

      releaseFirst();
      await Promise.resolve();
      // Cooldown before the queued microtask wake runs.
      await manager.cooldown();
      await jest.advanceTimersByTimeAsync(0);

      expect(claim).toHaveBeenCalledTimes(1);
    } finally {
      await manager.stop();
      jest.useRealTimers();
    }
  });
});
