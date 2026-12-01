import { TimerStatus, type Timer } from "../../core/types";
import { cloneTimer } from "./shared";
import type { MemoryStoreRuntime } from "./runtime";

function getTimerClaimKey(timerId: string): string {
  return `timer:claim:${timerId}`;
}

export async function createTimer(
  runtime: MemoryStoreRuntime,
  timer: Timer,
): Promise<void> {
  runtime.assertOwnership();
  runtime.timers.set(timer.id, cloneTimer(timer));
  await runtime.persistDurableMutation();
}

export async function getReadyTimers(
  runtime: MemoryStoreRuntime,
  now: Date,
): Promise<Timer[]> {
  const ready: Timer[] = [];
  runtime.timers.forEachReadyUpTo(now, (timer) => {
    ready.push(cloneTimer(timer));
  });
  return ready;
}

export function claimReadyTimers(
  runtime: MemoryStoreRuntime,
  now: Date,
  limit: number,
  workerId: string,
  ttlMs: number,
): Timer[] {
  runtime.assertOwnership();
  const claimNow = Date.now();
  runtime.pruneExpiredLocks(claimNow);
  const claimed: Timer[] = [];

  runtime.timers.forEachReadyUpTo(now, (timer) => {
    const claimKey = getTimerClaimKey(timer.id);
    const existing = runtime.locks.get(claimKey);
    if (existing && existing.expires > claimNow) {
      return;
    }

    runtime.locks.set(claimKey, {
      id: workerId,
      expires: claimNow + ttlMs,
    });
    claimed.push(cloneTimer(timer));
    if (claimed.length >= limit) {
      return false;
    }
  });

  return claimed;
}

export async function markTimerFired(
  runtime: MemoryStoreRuntime,
  timerId: string,
): Promise<void> {
  runtime.assertOwnership();
  const timer = runtime.timers.get(timerId);
  if (!timer) {
    return;
  }

  runtime.timers.set(timerId, {
    ...timer,
    status: TimerStatus.Fired,
  });
  await runtime.persistDurableMutation();
}

export async function deleteTimer(
  runtime: MemoryStoreRuntime,
  timerId: string,
): Promise<void> {
  runtime.assertOwnership();
  if (!runtime.timers.delete(timerId)) {
    return;
  }

  await runtime.persistDurableMutation();
}

export async function claimTimer(
  runtime: MemoryStoreRuntime,
  timerId: string,
  workerId: string,
  ttlMs: number,
): Promise<boolean> {
  runtime.assertOwnership();
  const claimKey = getTimerClaimKey(timerId);
  const now = Date.now();
  runtime.pruneExpiredLocks(now);
  const existing = runtime.locks.get(claimKey);
  if (existing && existing.expires > now) {
    return false;
  }

  runtime.locks.set(claimKey, {
    id: workerId,
    expires: now + ttlMs,
  });
  return true;
}

export async function renewTimerClaim(
  runtime: MemoryStoreRuntime,
  timerId: string,
  workerId: string,
  ttlMs: number,
): Promise<boolean> {
  runtime.assertOwnership();
  const claimKey = getTimerClaimKey(timerId);
  const now = Date.now();
  runtime.pruneExpiredLocks(now);
  const existing = runtime.locks.get(claimKey);
  if (!existing || existing.id !== workerId) {
    return false;
  }

  runtime.locks.set(claimKey, {
    id: workerId,
    expires: now + ttlMs,
  });
  return true;
}

export async function releaseTimerClaim(
  runtime: MemoryStoreRuntime,
  timerId: string,
  workerId: string,
): Promise<boolean> {
  runtime.assertOwnership();
  const claimKey = getTimerClaimKey(timerId);
  const now = Date.now();
  runtime.pruneExpiredLocks(now);
  const existing = runtime.locks.get(claimKey);
  if (!existing || existing.id !== workerId || existing.expires <= now) {
    return false;
  }

  runtime.locks.delete(claimKey);
  return true;
}

export async function finalizeClaimedTimer(
  runtime: MemoryStoreRuntime,
  timerId: string,
  workerId: string,
): Promise<boolean> {
  runtime.assertOwnership();
  const claimKey = getTimerClaimKey(timerId);
  const now = Date.now();
  runtime.pruneExpiredLocks(now);
  const existing = runtime.locks.get(claimKey);
  if (!existing || existing.id !== workerId || existing.expires <= now) {
    return false;
  }

  const timer = runtime.timers.get(timerId);
  if (!timer) {
    runtime.locks.delete(claimKey);
    return true;
  }

  runtime.timers.delete(timerId);
  runtime.locks.delete(claimKey);
  await runtime.persistDurableMutation();
  return true;
}
