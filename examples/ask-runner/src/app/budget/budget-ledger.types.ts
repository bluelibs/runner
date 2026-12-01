export interface UsageLike {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
  } | null;
}

export interface BudgetSnapshot {
  day: string;
  spentUsd: number;
  requestCount: number;
  stopped: boolean;
  stopReason: string | null;
  remainingUsd: number;
}

export interface DayState {
  spentUsd: number;
  reservedUsd: number;
  requestCount: number;
  stopped: boolean;
  stopReason: string | null;
}

export interface AuditEntry {
  timestamp: string;
  day: string;
  ip: string;
  queryHash: string;
  model: string;
  estimatedCostUsd: number;
  chargedCostUsd: number;
  status: "ok" | "rejected";
}

export interface RateWindowState {
  bucket: string | null;
  countsByIp: Map<string, number>;
}

export interface BudgetLedgerState {
  dayStateByDay: Map<string, DayState>;
  minuteWindow: RateWindowState;
  hourWindow: RateWindowState;
  dayWindow: RateWindowState;
  audit: AuditEntry[];
}

export interface BudgetLedgerStorageLimits {
  maxAuditEntries: number;
  maxTrackedMinuteIps: number;
  maxTrackedHourIps: number;
  maxTrackedDayIps: number;
  maxTrackedDays: number;
}

export const defaultBudgetLedgerStorageLimits: BudgetLedgerStorageLimits = {
  maxAuditEntries: 2_000,
  maxTrackedMinuteIps: 2_000,
  maxTrackedHourIps: 10_000,
  maxTrackedDayIps: 20_000,
  maxTrackedDays: 7,
};

/**
 * Public budget-control API exposed to ask-runner resources and admin routes.
 */
export interface BudgetLedger {
  /**
   * Enforces per-minute/hour/day IP request limits and throws when exceeded.
   */
  enforceIpLimit(input: {
    day: string;
    minuteBucket: string;
    hourBucket: string;
    ip: string;
  }): void;
  /**
   * Sets aside spend before calling the provider. The returned function settles
   * the reservation using reported usage or the reserved cost if usage is absent.
   */
  reserveSpend(input: {
    day: string;
    ip: string;
    query: string;
    model: string;
    projectedCostUsd: number;
  }): (result: {
    usage: UsageLike | null;
    model?: string;
    status: AuditEntry["status"];
  }) => BudgetSnapshot;
  /**
   * Stops new spend for the day and returns the updated snapshot.
   */
  stopForDay(day: string, reason: string): BudgetSnapshot;
  /**
   * Reopens spending for the day and returns the updated snapshot.
   */
  resume(day: string): BudgetSnapshot;
  /**
   * Returns the current day snapshot.
   */
  getSnapshot(day: string): BudgetSnapshot;
}

export function createBudgetLedgerState(): BudgetLedgerState {
  return {
    dayStateByDay: new Map(),
    minuteWindow: { bucket: null, countsByIp: new Map() },
    hourWindow: { bucket: null, countsByIp: new Map() },
    dayWindow: { bucket: null, countsByIp: new Map() },
    audit: [],
  };
}
