import path from "path";

import { r } from "@bluelibs/runner";

import { missingConfigError } from "../errors";
import { loadEnvFile, resolveEnvFilePath } from "./env-file";

export interface AskRunnerPricing {
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
  /** Conservative prompt ceiling covered by the configured rates. */
  maxRatedPromptTokens?: number;
}

export interface AskRunnerConfig {
  openAiApiKey: string;
  openAiApiUrl: string | null;
  adminSecret: string;
  host: string;
  port: number;
  sqlitePath: string;
  dailyBudgetUsd: number;
  trustProxy: false | number | string;
  rateLimitPerMinute: number;
  rateLimitPerHour: number;
  rateLimitPerDay: number;
  maxConcurrentOpenAiCalls: number;
  maxInputChars: number;
  model: string;
  maxOutputTokens: number;
  reasoningEffort: "minimal" | "low" | "medium" | "high";
  serviceTier: "auto" | "default" | "flex" | "priority";
  pricing: AskRunnerPricing;
}

export const appConfig = r
  .resource("config")
  .init(async (): Promise<AskRunnerConfig> => {
    const env = {
      ...loadEnvFile(resolveEnvFilePath()),
      ...process.env,
    };

    const openAiApiUrl =
      optionalEnv(env, "OPENAI_API_URL") ?? optionalEnv(env, "OPENAI_BASE_URL");
    const model = getEnv(env, "ASK_RUNNER_MODEL", "gpt-5.4");
    const serviceTier = serviceTierEnv(
      env,
      "ASK_RUNNER_SERVICE_TIER",
      "priority",
    );

    return {
      openAiApiKey: requiredEnv(env, "OPENAI_API_KEY"),
      openAiApiUrl,
      adminSecret: requiredAdminSecret(env),
      host: getEnv(env, "ASK_RUNNER_HOST", "127.0.0.1"),
      port: portEnv(env, "ASK_RUNNER_PORT", 3010),
      sqlitePath: path.resolve(
        process.cwd(),
        getEnv(env, "ASK_RUNNER_SQLITE_PATH", "./ask-runner.db"),
      ),
      dailyBudgetUsd: numberEnvFallback(
        env,
        ["MAXIMUM_DAILY_BUDGET", "ASK_RUNNER_DAILY_BUDGET_USD"],
        5,
      ),
      trustProxy: proxyTrustEnv(env),
      rateLimitPerMinute: integerEnv(
        env,
        "ASK_RUNNER_RATE_LIMIT_PER_MINUTE",
        5,
      ),
      rateLimitPerHour: integerEnv(env, "ASK_RUNNER_RATE_LIMIT_PER_HOUR", 60),
      rateLimitPerDay: integerEnv(env, "ASK_RUNNER_RATE_LIMIT_PER_DAY", 100),
      maxConcurrentOpenAiCalls: integerEnv(
        env,
        "ASK_RUNNER_MAX_CONCURRENT_OPENAI_CALLS",
        2,
      ),
      maxInputChars: integerEnv(env, "ASK_RUNNER_MAX_INPUT_CHARS", 1000),
      model,
      maxOutputTokens: integerEnv(env, "ASK_RUNNER_MAX_OUTPUT_TOKENS", 10000),
      reasoningEffort: reasoningEnv(env, "ASK_RUNNER_REASONING_EFFORT", "low"),
      serviceTier,
      pricing: pricingEnv(env, { openAiApiUrl, model, serviceTier }),
    };
  })
  .build();

function requiredAdminSecret(env: Record<string, string | undefined>): string {
  const secret = requiredEnv(env, "ASK_RUNNER_ADMIN_SECRET");
  if (secret.length < 32) {
    throw missingConfigError.new({
      message:
        "Set ASK_RUNNER_ADMIN_SECRET to a unique secret of at least 32 characters.",
    });
  }
  return secret;
}

function requiredEnv(
  env: Record<string, string | undefined>,
  name: string,
): string {
  const value = env[name]?.trim();
  if (!value) {
    throw missingConfigError.new({
      message: `Missing required environment variable ${name}.`,
    });
  }

  return value;
}

function getEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: string,
): string {
  const value = env[name]?.trim();
  return value && value.length > 0 ? value : fallback;
}

function optionalEnv(
  env: Record<string, string | undefined>,
  name: string,
): string | null {
  const value = env[name]?.trim();
  return value && value.length > 0 ? value : null;
}

function integerEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    missingConfigError.throw({
      message: `Environment variable ${name} must be a positive integer.`,
    });
  }

  return parsed;
}

function portEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    missingConfigError.throw({
      message: `Environment variable ${name} must be a non-negative integer.`,
    });
  }

  return parsed;
}

function numberEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    missingConfigError.throw({
      message: `Environment variable ${name} must be a non-negative number.`,
    });
  }

  return parsed;
}

function pricingEnv(
  env: Record<string, string | undefined>,
  config: Pick<AskRunnerConfig, "openAiApiUrl" | "model" | "serviceTier">,
): AskRunnerPricing {
  // OpenAI's Fast mode rates for GPT-5.4 apply through 272K prompt tokens.
  const bundled =
    config.openAiApiUrl === null &&
    config.model === "gpt-5.4" &&
    config.serviceTier === "priority"
      ? {
          inputPer1M: 5,
          cachedInputPer1M: 0.5,
          outputPer1M: 30,
          maxRatedPromptTokens: 272_000,
        }
      : undefined;

  return {
    inputPer1M: priceEnv(
      env,
      "ASK_RUNNER_PRICE_INPUT_PER_1M",
      bundled?.inputPer1M,
    ),
    cachedInputPer1M: priceEnv(
      env,
      "ASK_RUNNER_PRICE_CACHED_INPUT_PER_1M",
      bundled?.cachedInputPer1M,
    ),
    outputPer1M: priceEnv(
      env,
      "ASK_RUNNER_PRICE_OUTPUT_PER_1M",
      bundled?.outputPer1M,
    ),
    maxRatedPromptTokens: bundled?.maxRatedPromptTokens,
  };
}

function priceEnv(
  env: Record<string, string | undefined>,
  name: string,
  bundled?: number,
): number {
  const raw = optionalEnv(env, name);
  if (raw === null && bundled !== undefined) return bundled;

  const value = Number(requiredEnv(env, name));
  const minimum = bundled ?? 0;
  if (!Number.isFinite(value) || value < minimum) {
    throw missingConfigError.new({
      message: `Environment variable ${name} must be a finite number at least ${minimum}.`,
    });
  }
  return value;
}

function numberEnvFallback(
  env: Record<string, string | undefined>,
  names: string[],
  fallback: number,
): number {
  for (const name of names) {
    const raw = env[name];
    if (raw !== undefined && raw.trim() !== "") {
      return numberEnv(env, name, fallback);
    }
  }

  return fallback;
}

function proxyTrustEnv(
  env: Record<string, string | undefined>,
): AskRunnerConfig["trustProxy"] {
  const value = getEnv(env, "ASK_RUNNER_TRUST_PROXY", "false");
  if (value === "false" || value === "0") return false;
  if (value === "true") {
    throw missingConfigError.new({
      message:
        "Set ASK_RUNNER_TRUST_PROXY to a trusted proxy address, CIDR, or hop count.",
    });
  }
  if (/^[0-9]+$/.test(value)) {
    const hops = Number(value);
    if (!Number.isSafeInteger(hops) || hops < 1) {
      throw missingConfigError.new({
        message: "Proxy hop count must be a positive safe integer.",
      });
    }
    return hops;
  }
  return value;
}

function reasoningEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: AskRunnerConfig["reasoningEffort"],
): AskRunnerConfig["reasoningEffort"] {
  const value = getEnv(env, name, fallback);
  if (
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high"
  ) {
    return value;
  }

  missingConfigError.throw({
    message: `Environment variable ${name} must be one of minimal|low|medium|high.`,
  });
  return fallback;
}

function serviceTierEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: AskRunnerConfig["serviceTier"],
): AskRunnerConfig["serviceTier"] {
  const value = getEnv(env, name, fallback);
  if (
    value === "auto" ||
    value === "default" ||
    value === "flex" ||
    value === "priority"
  ) {
    return value;
  }

  missingConfigError.throw({
    message: `Environment variable ${name} must be one of auto|default|flex|priority.`,
  });
  return fallback;
}
