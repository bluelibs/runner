import { r } from "@bluelibs/runner";

import { aiDocsPrompt } from "./ai-docs.resource";
import {
  type AskRunnerStreamResult,
  type StreamAskRunnerInput,
  streamAskRunnerInputSchema,
} from "./ask-runner.contract";
import { askRunnerBudgetMiddleware } from "./ask-runner.middleware";
import { runBudgetedOpenAiCall } from "./ask-runner.openai";
import { consumeMarkdownResponseStream } from "./openai-stream";
import { openAiClient } from "./openai.resource";
import { openAiSemaphore } from "./openai-semaphore.resource";
import { budgetLedger } from "../budget/budget-ledger.resource";
import { appConfig } from "../config/app-config.resource";
import { invalidQueryError } from "../errors";

export const streamAskRunnerTask = r
  .task<StreamAskRunnerInput>("streamAskRunner")
  .inputSchema(streamAskRunnerInputSchema)
  .dependencies({
    appConfig,
    aiDocsPrompt,
    openAiClient,
    openAiSemaphore,
    budgetLedger,
  })
  .middleware([askRunnerBudgetMiddleware])
  .throws([invalidQueryError])
  .run(async (input, deps): Promise<AskRunnerStreamResult> => {
    return runBudgetedOpenAiCall(
      { ...input, appConfig: deps.appConfig, aiDocsPrompt: deps.aiDocsPrompt },
      deps,
      async ({ client, request, signal, reportResponse }) => {
        const stream = await client.responses.create(
          { ...request, stream: true },
          { signal },
        );
        const result = await consumeMarkdownResponseStream(
          stream,
          input.writer,
          signal,
          reportResponse,
        );

        return {
          ...result,
          aiDocsVersion: deps.aiDocsPrompt.version,
        };
      },
    );
  })
  .build();
