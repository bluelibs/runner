import crypto from "crypto";

import { r } from "@bluelibs/runner";

import {
  appConfig,
  type AskRunnerPricing,
} from "../config/app-config.resource";
import {
  appendBoundedAuditEntry,
  ensureLedgerDayState,
  incrementWindowCount,
} from "./budget-ledger.storage";
import {
  createBudgetLedgerState,
  defaultBudgetLedgerStorageLimits,
  type BudgetLedger,
  type BudgetLedgerState,
  type BudgetLedgerStorageLimits,
  type UsageLike,
} from "./budget-ledger.types";
import {
  dailyBudgetExceededError,
  rateLimitExceededError,
  unauthorizedAdminError,
} from "../errors";

export {
  createBudgetLedgerState,
  defaultBudgetLedgerStorageLimits,
  type BudgetLedger,
  type BudgetLedgerState,
  type BudgetLedgerStorageLimits,
  type BudgetSnapshot,
  type UsageLike,
} from "./budget-ledger.types";

export const budgetLedger = r
  .resource("budgetLedger")
  .dependencies({ appConfig })
  .context<BudgetLedgerState>(createBudgetLedgerState)
  .init(async (_config, { appConfig }, context): Promise<BudgetLedger> => {
    return createBudgetLedger(
      context,
      appConfig.dailyBudgetUsd,
      appConfig.pricing,
      {
        perMinute: appConfig.rateLimitPerMinute,
        perHour: appConfig.rateLimitPerHour,
        perDay: appConfig.rateLimitPerDay,
      },
    );
  })
  .build();

/**
 * Creates the in-memory budget ledger used by ask-runner to enforce spending
 * and rate-limit decisions for a given day.
 */
export function createBudgetLedger(
  state: BudgetLedgerState,
  dailyBudgetUsd: number,
  pricing: AskRunnerPricing,
  rateLimits: { perMinute: number; perHour: number; perDay: number },
  storageLimits: BudgetLedgerStorageLimits = defaultBudgetLedgerStorageLimits,
): BudgetLedger {
  return {
    enforceIpLimit({ day, minuteBucket, hourBucket, ip }) {
      ensureLedgerDayState(state, day, storageLimits);
      const minuteCount = incrementWindowCount(
        state.minuteWindow,
        minuteBucket,
        ip,
        storageLimits.maxTrackedMinuteIps,
      );
      const hourCount = incrementWindowCount(
        state.hourWindow,
        hourBucket,
        ip,
        storageLimits.maxTrackedHourIps,
      );
      const dayCount = incrementWindowCount(
        state.dayWindow,
        day,
        ip,
        storageLimits.maxTrackedDayIps,
      );

      if (minuteCount > rateLimits.perMinute) {
        rateLimitExceededError.throw({
          message: "Rate limit exceeded for this minute.",
        });
      }

      if (hourCount > rateLimits.perHour) {
        rateLimitExceededError.throw({
          message: "Rate limit exceeded for this hour.",
        });
      }

      if (dayCount > rateLimits.perDay) {
        rateLimitExceededError.throw({
          message: "Rate limit exceeded for this day.",
        });
      }
    },

    reserveSpend({ day, ip, query, model, projectedCostUsd }) {
      const dayState = ensureLedgerDayState(state, day, storageLimits);
      if (dayState.stopped) {
        dailyBudgetExceededError.throw({
          message: dayState.stopReason ?? "Asking is stopped for today.",
        });
      }
      const reservedUsd = roundUsd(dayState.reservedUsd + projectedCostUsd);
      if (roundUsd(dayState.spentUsd + reservedUsd) > dailyBudgetUsd) {
        dailyBudgetExceededError.throw({
          message: "Projected cost would exceed the daily budget.",
        });
      }
      dayState.reservedUsd = reservedUsd;
      let settled = false;
      return (result) => {
        if (settled) return this.getSnapshot(day);
        settled = true;
        const reportedCostUsd = result.usage
          ? calculateUsageCost(result.usage, pricing)
          : undefined;
        const chargedCostUsd = reportedCostUsd ?? projectedCostUsd;
        dayState.reservedUsd = roundUsd(
          dayState.reservedUsd - projectedCostUsd,
        );
        dayState.spentUsd = roundUsd(dayState.spentUsd + chargedCostUsd);
        dayState.requestCount += 1;
        if (dayState.spentUsd >= dailyBudgetUsd && !dayState.stopped) {
          dayState.stopped = true;
          dayState.stopReason = "Daily budget reached.";
        }
        appendBoundedAuditEntry(
          state,
          {
            timestamp: new Date().toISOString(),
            day,
            ip,
            queryHash: sha1(query),
            model: result.model ?? model,
            estimatedCostUsd: projectedCostUsd,
            chargedCostUsd,
            status: result.status,
          },
          storageLimits,
        );
        return this.getSnapshot(day);
      };
    },

    stopForDay(day, reason) {
      const dayState = ensureLedgerDayState(state, day, storageLimits);
      dayState.stopped = true;
      dayState.stopReason = reason;
      return this.getSnapshot(day);
    },

    resume(day) {
      const dayState = ensureLedgerDayState(state, day, storageLimits);
      dayState.stopped = false;
      dayState.stopReason = null;
      return this.getSnapshot(day);
    },

    getSnapshot(day) {
      const dayState = ensureLedgerDayState(state, day, storageLimits);
      return {
        day,
        spentUsd: dayState.spentUsd,
        requestCount: dayState.requestCount,
        stopped: dayState.stopped,
        stopReason: dayState.stopReason,
        remainingUsd: Math.max(
          0,
          roundUsd(dailyBudgetUsd - dayState.spentUsd - dayState.reservedUsd),
        ),
      };
    },
  };
}

export function calculateUsageCost(
  usage: UsageLike,
  pricing: AskRunnerPricing,
): number | undefined {
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  const cachedTokens = usage.input_tokens_details?.cached_tokens;
  if (
    !isTokenCount(inputTokens) ||
    !isTokenCount(outputTokens) ||
    (cachedTokens !== undefined &&
      (!isTokenCount(cachedTokens) || cachedTokens > inputTokens))
  ) {
    return undefined;
  }

  const inputRate =
    cachedTokens === undefined
      ? Math.max(pricing.inputPer1M, pricing.cachedInputPer1M)
      : pricing.inputPer1M;
  const cached = cachedTokens ?? 0;
  const inputCost = ((inputTokens - cached) * inputRate) / 1_000_000;
  const cachedInputCost = (cached * pricing.cachedInputPer1M) / 1_000_000;
  const outputCost = (outputTokens * pricing.outputPer1M) / 1_000_000;
  const cost = inputCost + cachedInputCost + outputCost;
  return Number.isFinite(cost) ? roundUsd(cost) : undefined;
}

function isTokenCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function assertAdminSecret(
  actual: string | undefined,
  expected: string,
): void {
  if (!actual || actual !== expected) {
    unauthorizedAdminError.throw({ message: "Invalid admin secret." });
  }
}

export function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function minuteBucket(date: Date): string {
  return date.toISOString().slice(0, 16);
}

export function hourBucket(date: Date): string {
  return date.toISOString().slice(0, 13);
}

function roundUsd(value: number): number {
  return Number(value.toFixed(8));
}

function sha1(value: string): string {
  return crypto.createHash("sha1").update(value).digest("hex");
}
