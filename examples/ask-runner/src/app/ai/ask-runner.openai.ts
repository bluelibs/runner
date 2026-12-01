import { errors, Semaphore } from "@bluelibs/runner";
import type OpenAI from "openai";

import type { AiDocsPrompt } from "./ai-docs.resource";
import {
  buildAskRunnerRequest,
  estimateProjectedCostUsd,
} from "./ask-runner-request";
import { dayKey, type BudgetLedger } from "../budget/budget-ledger.resource";
import type { AskRunnerConfig } from "../config/app-config.resource";
import { rateLimitExceededError } from "../errors";

interface AskRunnerOpenAiInput {
  appConfig: Pick<
    AskRunnerConfig,
    "model" | "serviceTier" | "reasoningEffort" | "maxOutputTokens" | "pricing"
  >;
  aiDocsPrompt: Pick<AiDocsPrompt, "content" | "version">;
  query: string;
  ip: string;
  signal?: AbortSignal;
}

interface OpenAiExecutionDeps {
  openAiClient: OpenAI;
  openAiSemaphore: Semaphore;
  budgetLedger: BudgetLedger;
}

interface OpenAiRequestExecution {
  client: OpenAI;
  request: ReturnType<typeof buildAskRunnerRequest>;
  signal: AbortSignal;
  reportResponse(response: OpenAI.Responses.Response): void;
}

export async function runBudgetedOpenAiCall<T>(
  input: AskRunnerOpenAiInput,
  deps: OpenAiExecutionDeps,
  run: (execution: OpenAiRequestExecution) => Promise<T>,
): Promise<T> {
  const { openAiSemaphore, budgetLedger } = deps;
  if (openAiSemaphore.getWaitingCount() >= openAiSemaphore.getMaxPermits()) {
    throw rateLimitExceededError.new({
      message: "Too many requests are waiting for OpenAI.",
    });
  }

  const timeout = AbortSignal.timeout(45_000);
  const signal = input.signal
    ? AbortSignal.any([input.signal, timeout])
    : timeout;

  return openAiSemaphore
    .withPermit(
      async () => {
        signal.throwIfAborted();
        const request = buildAskRunnerRequest({
          model: input.appConfig.model,
          serviceTier: input.appConfig.serviceTier,
          reasoningEffort: input.appConfig.reasoningEffort,
          maxOutputTokens: input.appConfig.maxOutputTokens,
          aiDocsContent: input.aiDocsPrompt.content,
          aiDocsVersion: input.aiDocsPrompt.version,
          query: input.query,
        });

        const settle = budgetLedger.reserveSpend({
          day: dayKey(new Date()),
          ip: input.ip,
          query: input.query,
          model: request.model,
          projectedCostUsd: estimateProjectedCostUsd(
            request,
            input.appConfig.pricing,
          ),
        });
        let response: OpenAI.Responses.Response | undefined;
        let status: "ok" | "rejected" = "rejected";
        try {
          const result = await run({
            client: deps.openAiClient,
            request,
            signal,
            reportResponse: (value) => {
              response = value;
            },
          });
          signal.throwIfAborted();
          status = "ok";
          return result;
        } finally {
          settle({
            usage: response?.usage ?? null,
            model: response?.model,
            status,
          });
        }
      },
      { signal },
    )
    .catch((error) => {
      if (timeout.aborted && signal.reason === timeout.reason) {
        throw errors.middlewareTimeoutError.new({
          message: "Operation timed out after 45000ms.",
        });
      }
      throw error;
    });
}
