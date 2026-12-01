import { r, run } from "@bluelibs/runner";

import {
  appConfig,
  type AskRunnerConfig,
} from "../app/config/app-config.resource";

describe("ask-runner app config", () => {
  const envKeys = [
    "OPENAI_API_KEY",
    "ASK_RUNNER_ADMIN_SECRET",
    "ASK_RUNNER_TRUST_PROXY",
    "OPENAI_API_URL",
    "OPENAI_BASE_URL",
    "ASK_RUNNER_MODEL",
    "ASK_RUNNER_SERVICE_TIER",
    "ASK_RUNNER_PRICE_INPUT_PER_1M",
    "ASK_RUNNER_PRICE_CACHED_INPUT_PER_1M",
    "ASK_RUNNER_PRICE_OUTPUT_PER_1M",
  ] as const;

  afterEach(() => {
    for (const key of envKeys) {
      delete process.env[key];
    }
  });

  async function loadConfig(): Promise<AskRunnerConfig> {
    const reader = r
      .resource("configReader")
      .dependencies({ appConfig })
      .init(async (_config, deps) => deps.appConfig)
      .build();

    const root = r.resource("root").register([appConfig, reader]).build();
    const runtime = await run(root);

    try {
      return runtime.getResourceValue(reader);
    } finally {
      await runtime.dispose();
    }
  }

  test("defaults trustProxy to false when the env var is unset", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.ASK_RUNNER_ADMIN_SECRET = "test-secret".repeat(4);

    const config = await loadConfig();

    expect(config.trustProxy).toBe(false);
  });

  test.each([
    ["10.0.0.0/8", "10.0.0.0/8"],
    ["1", 1],
  ])(
    "allows explicitly trusting proxy setting %s",
    async (setting, expected) => {
      process.env.OPENAI_API_KEY = "test-key";
      process.env.ASK_RUNNER_ADMIN_SECRET = "test-secret".repeat(4);
      process.env.ASK_RUNNER_TRUST_PROXY = setting;

      const config = await loadConfig();

      expect(config.trustProxy).toBe(expected);
    },
  );

  test("requires a scoped proxy trust setting", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.ASK_RUNNER_ADMIN_SECRET = "test-secret".repeat(4);
    process.env.ASK_RUNNER_TRUST_PROXY = "true";

    await expect(loadConfig()).rejects.toThrow(/trusted proxy address/);
  });

  test("uses the bundled priority rates and enforces their short-context threshold", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.ASK_RUNNER_ADMIN_SECRET = "test-secret".repeat(4);

    expect((await loadConfig()).pricing).toEqual({
      inputPer1M: 5,
      cachedInputPer1M: 0.5,
      outputPer1M: 30,
      maxRatedPromptTokens: 272_000,
    });
  });

  test("rejects stale pricing overrides for the bundled model and tier", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.ASK_RUNNER_ADMIN_SECRET = "test-secret".repeat(4);
    process.env.ASK_RUNNER_PRICE_OUTPUT_PER_1M = "2";

    await expect(loadConfig()).rejects.toThrow(/at least 30/);
  });

  test.each([
    ["ASK_RUNNER_MODEL", "another-model"],
    ["ASK_RUNNER_SERVICE_TIER", "default"],
    ["OPENAI_BASE_URL", "https://provider.test/v1"],
  ])(
    "requires explicit prices when %s changes the provider configuration",
    async (key, value) => {
      process.env.OPENAI_API_KEY = "test-key";
      process.env.ASK_RUNNER_ADMIN_SECRET = "test-secret".repeat(4);
      process.env[key] = value;

      await expect(loadConfig()).rejects.toThrow(
        /ASK_RUNNER_PRICE_INPUT_PER_1M/,
      );

      process.env.ASK_RUNNER_PRICE_INPUT_PER_1M = "10";
      process.env.ASK_RUNNER_PRICE_CACHED_INPUT_PER_1M = "2";
      process.env.ASK_RUNNER_PRICE_OUTPUT_PER_1M = "50";

      expect((await loadConfig()).pricing).toEqual({
        inputPer1M: 10,
        cachedInputPer1M: 2,
        outputPer1M: 50,
      });
    },
  );

  test("rejects the old admin secret template", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.ASK_RUNNER_ADMIN_SECRET = "change-me";

    await expect(loadConfig()).rejects.toThrow(/unique secret/);
  });
});
