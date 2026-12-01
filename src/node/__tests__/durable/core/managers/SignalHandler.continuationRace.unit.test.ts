import { durableSignalNotWaitingError } from "../../../../../errors";
import { createSignalWaiterSortKey } from "../../../../durable/core/signalWaiters";
import { ExecutionStatus } from "../../../../durable/core/types";
import type { MemoryStore } from "../../../../durable/store/MemoryStore";
import {
  Paid,
  signalSetup,
} from "../../helpers/DurableService.signal.test.helpers";
import { sleepingExecution } from "../../helpers/DurableService.unit.helpers";

async function setupContinuationRace(
  prepareTip: (store: MemoryStore) => Promise<void>,
  prepareRoot?: (store: MemoryStore) => Promise<void>,
) {
  const setup = await signalSetup({
    executionId: "root",
    executionOverrides: { status: ExecutionStatus.Running },
    storeOverrides: {
      commitSignalDelivery: async (params) =>
        setup.base.commitSignalDelivery(params),
      peekNextSignalWaiter: async (...args) => {
        if (args[0] === "root") {
          const root = (await setup.base.getExecution("root"))!;
          await setup.base.createContinuedExecution({
            priorExecution: {
              ...root,
              status: ExecutionStatus.ContinuedAsNew,
              continuedAsExecutionId: "tip",
            },
            successorExecution: sleepingExecution({
              id: "tip",
              continuedFromExecutionId: "root",
            }),
          });
          await prepareTip(setup.base);
        }
        return setup.base.peekNextSignalWaiter(...args);
      },
    },
  });
  await prepareRoot?.(setup.base);
  return setup;
}

async function seedWaiter(
  store: MemoryStore,
  executionId: string,
): Promise<void> {
  await store.saveStepResult({
    executionId,
    stepId: "__signal:paid",
    result: { state: "waiting", signalId: "paid" },
    completedAt: new Date(),
  });
  await store.upsertSignalWaiter({
    executionId,
    signalId: "paid",
    stepId: "__signal:paid",
    sortKey: createSignalWaiterSortKey("paid", "__signal:paid"),
  });
}

describe("durable: SignalHandler vs concurrent continuation", () => {
  it("checks the successor when continuation races the root waiter read", async () => {
    const { base, queue, service } = await setupContinuationRace(
      (store) => seedWaiter(store, "tip"),
      (store) => seedWaiter(store, "root"),
    );

    await service.signal("root", Paid, { paidAt: 7 });

    expect((await base.getStepResult("tip", "__signal:paid"))?.result).toEqual({
      state: "completed",
      payload: { paidAt: 7 },
    });
    expect(await base.getSignalState("root", "paid")).toBeNull();
    expect((await base.getStepResult("root", "__signal:paid"))?.result).toEqual(
      {
        state: "waiting",
        signalId: "paid",
      },
    );
    expect((await base.getSignalState("tip", "paid"))?.queued).toEqual([]);
    expect(queue!.enqueued).toEqual([
      { type: "resume", payload: { executionId: "tip" } },
    ]);
  });

  it("leaves both runs untouched when the successor has no waiter", async () => {
    const { base, service } = await setupContinuationRace(async () => {});

    await expect(
      service.signal("root", Paid, { paidAt: 3 }),
    ).rejects.toMatchObject({
      id: durableSignalNotWaitingError.id,
    });

    expect(await base.getSignalState("root", "paid")).toBeNull();
    expect(await base.getSignalState("tip", "paid")).toBeNull();
  });
});
