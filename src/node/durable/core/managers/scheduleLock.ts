import { durableScheduleConfigError } from "../../../../errors";
import { withStoreLock, type LockingStore } from "../locking";
import { sleepMs } from "../utils";

export function withScheduleLock<T>(
  store: LockingStore,
  resource: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withStoreLock({
    store,
    resource,
    ttlMs: 10_000,
    maxAttempts: 20,
    retryDelayMs: 5,
    sleep: sleepMs,
    onLockUnavailable: () =>
      durableScheduleConfigError.throw({
        message: `Failed to acquire schedule lock for '${resource.slice(resource.indexOf(":") + 1)}'`,
      }),
    fn,
  });
}
