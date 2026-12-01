import {
  createBudgetLedger,
  createBudgetLedgerState,
} from "../app/budget/budget-ledger.resource";

test("holds projected spend until usage finalizes and releases unused funds", () => {
  const ledger = createBudgetLedger(
    createBudgetLedgerState(),
    1,
    { inputPer1M: 1, cachedInputPer1M: 0.1, outputPer1M: 1 },
    { perMinute: 5, perHour: 10, perDay: 10 },
  );
  const input = {
    day: "2026-03-09",
    ip: "127.0.0.1",
    query: "what is runner",
    model: "gpt-5-mini",
    projectedCostUsd: 0.6,
  };

  const settle = ledger.reserveSpend(input);
  expect(ledger.getSnapshot(input.day).remainingUsd).toBe(0.4);
  expect(() => ledger.reserveSpend(input)).toThrow(/exceed the daily budget/);

  const snapshot = settle({
    usage: { input_tokens: 100_000, output_tokens: 0 },
    status: "ok",
  });
  expect(snapshot).toMatchObject({ remainingUsd: 0.9, requestCount: 1 });
  expect(settle({ usage: null, status: "rejected" })).toEqual(snapshot);
  expect(() => ledger.reserveSpend(input)).not.toThrow();
});

test.each([
  { input_tokens: 40 },
  { input_tokens: 40, output_tokens: Infinity },
  { input_tokens: 40, output_tokens: -1 },
  {
    input_tokens: 40,
    output_tokens: 2,
    input_tokens_details: { cached_tokens: 41 },
  },
])("charges the reserved estimate for malformed usage", (usage) => {
  const ledger = createBudgetLedger(
    createBudgetLedgerState(),
    1,
    { inputPer1M: 1, cachedInputPer1M: 0.1, outputPer1M: 1 },
    { perMinute: 5, perHour: 10, perDay: 10 },
  );
  const settle = ledger.reserveSpend({
    day: "2026-03-09",
    ip: "127.0.0.1",
    query: "what is runner",
    model: "gpt-5-mini",
    projectedCostUsd: 0.6,
  });

  expect(settle({ usage, status: "rejected" }).spentUsd).toBe(0.6);
});
