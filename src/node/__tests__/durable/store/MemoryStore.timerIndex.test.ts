import { MemoryStore } from "../../../durable/store/MemoryStore";
import { IndexedTimers } from "../../../durable/store/memory-store/IndexedTimers";
import { OrderedKeys } from "../../../durable/store/memory-store/OrderedKeys";
import {
  TimerStatus,
  TimerType,
  type Timer,
} from "../../../durable/core/types";

function makeTimer(id: string, fireAtMs: number, executionId?: string): Timer {
  return {
    id,
    type: TimerType.Sleep,
    fireAt: new Date(fireAtMs),
    status: TimerStatus.Pending,
    ...(executionId ? { executionId } : {}),
  };
}

describe("durable: MemoryStore timer index and bounded claims", () => {
  it("orders timers across negative, zero, positive, and max JS dates", async () => {
    const store = new MemoryStore();
    const timers = [
      makeTimer("max", 8.64e15),
      makeTimer("pos-b", 1_000),
      makeTimer("pos-a", 1_000),
      makeTimer("zero", 0),
      makeTimer("neg", -5_000),
    ];

    for (const timer of timers) {
      await store.createTimer(timer);
    }

    const readyZero = await store.getReadyTimers(new Date(0));
    expect(readyZero.map((timer) => timer.id)).toEqual(["neg", "zero"]);

    const readyPos = await store.getReadyTimers(new Date(1_000));
    expect(readyPos.map((timer) => timer.id)).toEqual([
      "neg",
      "zero",
      "pos-a",
      "pos-b",
    ]);

    const readyMax = await store.getReadyTimers(new Date(8.64e15));
    expect(readyMax.map((timer) => timer.id)).toEqual([
      "neg",
      "zero",
      "pos-a",
      "pos-b",
      "max",
    ]);
  });

  it("updates index entries on fireAt change, markTimerFired, delete, and clear", async () => {
    const index = new IndexedTimers();
    index.set("t1", makeTimer("t1", 100, "e1"));
    index.set("t1", makeTimer("t1", 500, "e1"));
    index.set("t2", makeTimer("t2", 200, "e1"));

    const at150: string[] = [];
    index.forEachReadyUpTo(new Date(150), (timer) => {
      at150.push(timer.id);
    });
    expect(at150).toEqual([]);

    const at600: string[] = [];
    index.forEachReadyUpTo(new Date(600), (timer) => {
      at600.push(timer.id);
    });
    expect(at600).toEqual(["t2", "t1"]);
    expect(index.forExecution("e1").map((timer) => timer.id)).toEqual([
      "t1",
      "t2",
    ]);

    index.set("t2", {
      ...makeTimer("t2", 200, "e1"),
      status: TimerStatus.Fired,
    });
    const afterFired: string[] = [];
    index.forEachReadyUpTo(new Date(600), (timer) => {
      afterFired.push(timer.id);
    });
    expect(afterFired).toEqual(["t1"]);

    index.clear();
    const afterClear: string[] = [];
    index.forEachReadyUpTo(new Date(8.64e15), (timer) => {
      afterClear.push(timer.id);
    });
    expect(afterClear).toEqual([]);
  });

  it("stops OrderedKeys.forEachUpTo at maxKey within a block", () => {
    const keys = new OrderedKeys();
    keys.add("a");
    keys.add("b");
    keys.add("c");

    const visited: string[] = [];
    keys.forEachUpTo("b", (key) => {
      visited.push(key);
    });
    expect(visited).toEqual(["a", "b"]);
  });

  it("skips already-claimed timers and stops at limit in claimReadyTimers", async () => {
    const store = new MemoryStore();
    await store.createTimer(makeTimer("t1", 10));
    await store.createTimer(makeTimer("t2", 20));
    await store.createTimer(makeTimer("t3", 30));
    await store.createTimer(makeTimer("t4", 40));

    expect(await store.claimTimer("t1", "other-worker", 60_000)).toBe(true);

    const claimed = await store.claimReadyTimers(new Date(100), 2, "w1", 5_000);
    expect(claimed.map((timer) => timer.id)).toEqual(["t2", "t3"]);
  });

  it("preserves fallback claimReadyTimers behavior when a subclass overrides claimTimer", async () => {
    class SubclassedClaimStore extends MemoryStore {
      override async claimTimer(
        timerId: string,
        workerId: string,
        ttlMs: number,
      ): Promise<boolean> {
        if (timerId === "t1") {
          return false;
        }
        return await super.claimTimer(timerId, workerId, ttlMs);
      }
    }

    const store = new SubclassedClaimStore();
    await store.createTimer(makeTimer("t1", 10));
    await store.createTimer(makeTimer("t2", 20));
    await store.createTimer(makeTimer("t3", 30));

    const claimed = await store.claimReadyTimers(new Date(100), 1, "w1", 5_000);
    expect(claimed.map((timer) => timer.id)).toEqual(["t2"]);

    // Mutating returned timer Date does not affect store index readiness.
    claimed[0].fireAt.setTime(999_999);
    expect(
      (await store.getReadyTimers(new Date(100))).map((timer) => timer.id),
    ).toEqual(["t1", "t2", "t3"]);
  });

  it("isolates fireAt Date mutations across createTimer, getReadyTimers, and claimReadyTimers", async () => {
    const store = new MemoryStore();
    const callerFireAt = new Date(50);
    await store.createTimer({
      id: "isolated",
      type: TimerType.Sleep,
      fireAt: callerFireAt,
      status: TimerStatus.Pending,
    });

    // Mutating caller's Date after createTimer must not shift stored fireAt or corrupt index deletion.
    callerFireAt.setTime(9_999_999);

    const ready = await store.getReadyTimers(new Date(50));
    expect(ready.map((timer) => timer.id)).toEqual(["isolated"]);
    ready[0].fireAt.setTime(8_888_888);

    const claimed = await store.claimReadyTimers(new Date(50), 1, "w1", 5_000);
    expect(claimed.map((timer) => timer.id)).toEqual(["isolated"]);
    claimed[0].fireAt.setTime(7_777_777);

    await store.deleteTimer("isolated");
    expect(await store.getReadyTimers(new Date(8.64e15))).toEqual([]);
  });
});
