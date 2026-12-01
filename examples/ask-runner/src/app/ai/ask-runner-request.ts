import type OpenAI from "openai";

import { buildSystemPrompt } from "./prompt";
import type { AskRunnerPricing } from "../config/app-config.resource";
import { invalidQueryError } from "../errors";

export const askRunnerMaxOpenAiOutputTokens = 20_000;

export interface AskRunnerInput {
  query: string;
  ip: string;
}

export interface AskRunnerOutput {
  markdown: string;
  model: string;
  usage: OpenAI.Responses.ResponseUsage | null;
  aiDocsVersion: string;
}

export interface AskRunnerStreamResult {
  model: string;
  usage: OpenAI.Responses.ResponseUsage | null;
  aiDocsVersion: string;
}

interface AskRunnerRequestInput {
  model: string;
  serviceTier: "auto" | "default" | "flex" | "priority";
  reasoningEffort: "minimal" | "low" | "medium" | "high";
  maxOutputTokens: number;
  aiDocsContent: string;
  aiDocsVersion: string;
  query: string;
}

type AskRunnerRequestParams = {
  prompt_cache_retention?: "24h";
  model: string;
  service_tier: AskRunnerRequestInput["serviceTier"];
  reasoning: { effort: AskRunnerRequestInput["reasoningEffort"] };
  prompt_cache_key: string;
  max_output_tokens: number;
  input: Array<{
    role: "system" | "user";
    content: Array<{
      type: "input_text";
      text: string;
    }>;
  }>;
};

export function buildAskRunnerRequest(
  input: AskRunnerRequestInput,
): AskRunnerRequestParams {
  return {
    model: input.model,
    service_tier: input.serviceTier,
    reasoning: { effort: input.reasoningEffort },
    prompt_cache_key: `ask-runner:${input.model}:${input.aiDocsVersion}`,
    prompt_cache_retention: "24h",
    max_output_tokens: Math.min(
      input.maxOutputTokens,
      askRunnerMaxOpenAiOutputTokens,
    ),
    input: [
      {
        role: "system",
        content: [
          {
            type: "input_text",
            text: buildSystemPrompt(input.aiDocsContent),
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "input_text", text: input.query }],
      },
    ],
  };
}

export function estimateProjectedCostUsd(
  request: AskRunnerRequestParams,
  pricing: AskRunnerPricing,
): number {
  // Byte-level tokenization can use one token per byte. Allow extra tokens
  // for the provider's framing of the two text messages.
  const inputTokens = request.input.reduce(
    (total, message) => total + Buffer.byteLength(message.content[0].text),
    256,
  );
  if (
    pricing.maxRatedPromptTokens !== undefined &&
    inputTokens > pricing.maxRatedPromptTokens
  ) {
    throw invalidQueryError.new({
      message: "The prompt exceeds the configured pricing tier's input limit.",
    });
  }
  const inputCostUsd =
    (inputTokens * Math.max(pricing.inputPer1M, pricing.cachedInputPer1M)) /
    1_000_000;
  const outputCostUsd =
    (request.max_output_tokens * pricing.outputPer1M) / 1_000_000;
  const precision = 100_000_000;
  return Math.ceil((inputCostUsd + outputCostUsd) * precision) / precision;
}
