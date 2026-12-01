import { r } from "@bluelibs/runner";

import { aiDocsPrompt } from "./ai-docs.resource";
import {
  type AskRunnerInput,
  type AskRunnerOutput,
  askRunnerInputSchema,
} from "./ask-runner.contract";
import { askRunnerBudgetMiddleware } from "./ask-runner.middleware";
import { runBudgetedOpenAiCall } from "./ask-runner.openai";
import { openAiClient } from "./openai.resource";
import { openAiSemaphore } from "./openai-semaphore.resource";
import { budgetLedger } from "../budget/budget-ledger.resource";
import { appConfig } from "../config/app-config.resource";
import { invalidQueryError } from "../errors";

export const askRunnerTask = r
  .task<AskRunnerInput>("askRunner")
  .inputSchema(askRunnerInputSchema)
  .dependencies({
    appConfig,
    aiDocsPrompt,
    openAiClient,
    openAiSemaphore,
    budgetLedger,
  })
  .middleware([askRunnerBudgetMiddleware])
  .throws([invalidQueryError])
  .run(async (input, deps): Promise<AskRunnerOutput> => {
    return runBudgetedOpenAiCall(
      { ...input, appConfig: deps.appConfig, aiDocsPrompt: deps.aiDocsPrompt },
      deps,
      async ({ client, request, signal, reportResponse }) => {
        const response = await client.responses.create(request, { signal });
        reportResponse(response);

        const markdown = response.output_text?.trim();
        if (!markdown) {
          throw invalidQueryError.new({
            message: "OpenAI returned an empty answer.",
          });
        }

        return {
          markdown,
          model: response.model,
          usage: response.usage ?? null,
          aiDocsVersion: deps.aiDocsPrompt.version,
        };
      },
    );
  })
  .build();
