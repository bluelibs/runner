import { TimerStatus, type Timer } from "../../core/types";
import { OrderedKeys } from "./OrderedKeys";

const DATE_MS_OFFSET = 8_640_000_000_000_000n;

function encodeFireAtMs(ms: number): string {
  return (BigInt(Math.trunc(ms)) + DATE_MS_OFFSET).toString().padStart(17, "0");
}

function timerScheduleKey(timer: Timer): string {
  return `${encodeFireAtMs(timer.fireAt.getTime())}:${timer.id}`;
}

/** Derived pending-timer indexes keep execution recovery and ready polling bounded. */
export class IndexedTimers extends Map<string, Timer> {
  private readonly byExecution = new Map<string, Set<string>>();
  private readonly pendingByFireAt = new OrderedKeys();
  private readonly scheduleKeyById = new Map<string, string>();

  override set(id: string, timer: Timer): this {
    this.delete(id);
    super.set(id, timer);
    if (timer.status === TimerStatus.Pending) {
      const scheduleKey = timerScheduleKey(timer);
      this.pendingByFireAt.add(scheduleKey);
      this.scheduleKeyById.set(id, scheduleKey);
      if (timer.executionId) {
        const ids =
          this.byExecution.get(timer.executionId) ?? new Set<string>();
        ids.add(id);
        this.byExecution.set(timer.executionId, ids);
      }
    }
    return this;
  }

  override delete(id: string): boolean {
    const timer = this.get(id);
    if (timer) {
      const scheduleKey = this.scheduleKeyById.get(id);
      if (scheduleKey !== undefined) {
        this.pendingByFireAt.delete(scheduleKey);
        this.scheduleKeyById.delete(id);
      }
      if (timer.executionId) {
        const ids = this.byExecution.get(timer.executionId);
        ids?.delete(id);
        if (ids?.size === 0) this.byExecution.delete(timer.executionId);
      }
    }
    return super.delete(id);
  }

  override clear(): void {
    super.clear();
    this.byExecution.clear();
    this.pendingByFireAt.clear();
    this.scheduleKeyById.clear();
  }

  forExecution(executionId: string): Timer[] {
    return [...(this.byExecution.get(executionId) ?? [])].map(
      (id) => this.get(id)!,
    );
  }

  forEachReadyUpTo(now: Date, visit: (timer: Timer) => boolean | void): void {
    // ASCII ';' (59) sorts immediately after ':' (58), capturing every id at `fireAt <= now`.
    const maxKey = `${encodeFireAtMs(now.getTime())};`;
    this.pendingByFireAt.forEachUpTo(maxKey, (key) =>
      visit(this.get(key.slice(18))!),
    );
  }
}
