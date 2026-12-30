import type { Timer } from "./types";

/** Missing priority on legacy timers is equivalent to the default priority. */
export function getTimerPriority(timer: Timer): number {
  return timer.priority ?? 0;
}

/** Orders ready timers by priority, then their existing due-time order. */
export function compareReadyTimers(left: Timer, right: Timer): number {
  const priorityDelta = getTimerPriority(right) - getTimerPriority(left);
  if (priorityDelta !== 0) return priorityDelta;

  const fireAtDelta = left.fireAt.getTime() - right.fireAt.getTime();
  if (fireAtDelta !== 0) return fireAtDelta;

  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}
