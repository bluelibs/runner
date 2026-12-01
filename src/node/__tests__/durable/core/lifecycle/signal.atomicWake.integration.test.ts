import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineEvent, r, resources, run } from "../../../../node";
import { durableResource } from "../../../../durable/core/resource";
import { PersistentMemoryStore } from "../../../../durable/store/PersistentMemoryStore";
import { TimerType } from "../../../../durable/core/types";
import { waitUntil } from "../../../../durable/test-utils";

it("resumes a committed signal after restart before the sender could dispatch it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runner-signal-wake-"));
  const filePath = join(directory, "snapshot.json");
  const durable = durableResource.fork("atomic-signal-wake");
  const Approved = defineEvent<{ value: number }>({ id: "approved" });
  const task = r
    .task("await-approval")
    .dependencies({ durable })
    .run(async (_input: undefined, { durable }) => {
      const result = await durable.use().waitForSignal(Approved, {
        stepId: "approval",
        timeoutMs: 60_000,
      });
      return result.kind === "signal" ? result.payload.value : null;
    })
    .build();
  const openRuntime = (store: PersistentMemoryStore, timersEnabled: boolean) =>
    run(
      r
        .resource("app")
        .register([
          resources.durable,
          durable.with({
            store,
            timers: { enabled: timersEnabled, pollIntervalMs: 5 },
            recovery: { onStartup: false, enabled: false },
          }),
          task,
        ])
        .build(),
      { logs: { printThreshold: null } },
    );

  try {
    const store = new PersistentMemoryStore({ filePath });
    const first = await openRuntime(store, false);
    let executionId: string;
    try {
      const sender = first.getResourceValue(durable);
      executionId = await sender.start(task, undefined);
      await waitUntil(
        async () =>
          (await store.peekNextSignalWaiter(executionId, Approved.id)) !== null,
        { timeoutMs: 5_000, intervalMs: 5 },
      );
      const commit = store.commitSignalDeliveryAndWake.bind(store);
      jest
        .spyOn(store, "commitSignalDeliveryAndWake")
        .mockImplementationOnce(async (delivery, wakeup) => {
          expect(await commit(delivery, wakeup)).toBe(true);
          throw new Error("sender stopped after commit");
        });
      await expect(
        sender.signal(executionId, Approved, { value: 42 }),
      ).rejects.toThrow("sender stopped after commit");
      expect(await store.getExecutionTimers(executionId)).toEqual([
        expect.objectContaining({
          id: `signal_resume:${executionId}:__signal:approval`,
          type: TimerType.Retry,
        }),
      ]);
    } finally {
      await first.dispose();
    }

    const reopenedStore = new PersistentMemoryStore({ filePath });
    const restarted = await openRuntime(reopenedStore, true);
    try {
      const worker = restarted.getResourceValue(durable);
      await expect(worker.wait(executionId, { timeout: 5_000 })).resolves.toBe(
        42,
      );
      const signalState = await reopenedStore.getSignalState(
        executionId,
        Approved.id,
      );
      expect(signalState?.history).toHaveLength(1);
    } finally {
      await restarted.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
