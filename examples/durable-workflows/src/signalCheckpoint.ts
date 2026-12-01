import { waitUntil } from "@bluelibs/runner/node";
import type { MemoryStore } from "@bluelibs/runner/node";

export async function waitForSignalCheckpoint(params: {
  store: MemoryStore;
  executionId: string;
  signalId: string;
  timeoutMs: number;
  intervalMs: number;
}): Promise<void> {
  await waitUntil(
    async () =>
      (await params.store.peekNextSignalWaiter(
        params.executionId,
        params.signalId,
      )) !== null,
    {
      timeoutMs: params.timeoutMs,
      intervalMs: params.intervalMs,
    },
  );
}
