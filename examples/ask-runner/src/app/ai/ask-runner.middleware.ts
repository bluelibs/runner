import { r } from "@bluelibs/runner";

import {
  budgetLedger,
  dayKey,
  hourBucket,
  minuteBucket,
} from "../budget/budget-ledger.resource";
import { appConfig } from "../config/app-config.resource";
import { invalidQueryError } from "../errors";

interface AskRunnerBudgetedInput {
  query: string;
  ip: string;
}

export const askRunnerBudgetMiddleware = r.middleware
  .task<void, AskRunnerBudgetedInput>("askRunnerBudgetPolicy")
  .dependencies({
    appConfig,
    budgetLedger,
  })
  .run(async ({ next, task }, deps) => {
    const normalizedQuery = task.input.query.trim();
    if (normalizedQuery.length === 0) {
      invalidQueryError.throw({ message: "Query must not be empty." });
    }

    if (normalizedQuery.length > deps.appConfig.maxInputChars) {
      invalidQueryError.throw({
        message: `Query exceeds ${deps.appConfig.maxInputChars} characters.`,
      });
    }

    const now = new Date();
    const day = dayKey(now);
    const hour = hourBucket(now);
    const minute = minuteBucket(now);
    deps.budgetLedger.enforceIpLimit({
      day,
      minuteBucket: minute,
      hourBucket: hour,
      ip: task.input.ip,
    });
    return next({
      ...task.input,
      query: normalizedQuery,
    });
  })
  .build();
