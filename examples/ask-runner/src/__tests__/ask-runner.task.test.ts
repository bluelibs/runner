import { EventEmitter, once } from "node:events";

import { Semaphore } from "@bluelibs/runner";

import { invalidQueryError } from "../app/errors";
import { askRunnerTask } from "../app/ai/ask-runner.task";
import { streamAskRunnerTask } from "../app/ai/stream-ask-runner.task";
import type { AskRunnerConfig } from "../app/config/app-config.resource";
import {
  createBudgetLedger,
  createBudgetLedgerState,
  dayKey,
} from "../app/budget/budget-ledger.resource";
import type { AiDocsPrompt } from "../app/ai/ai-docs.resource";

type AskRunnerDeps = Parameters<typeof askRunnerTask.run>[1];
type OpenAiClientDeps = Parameters<typeof askRunnerTask.run>[1]["openAiClient"];

function createDeps(): Omit<AskRunnerDeps, "openAiClient"> {
  const appConfig: AskRunnerConfig = {
    openAiApiKey: "test-key",
    openAiApiUrl: null,
    adminSecret: "test-secret",
    host: "127.0.0.1",
    port: 3010,
    sqlitePath: "/tmp/ask-runner.test.db",
    dailyBudgetUsd: 5,
    trustProxy: false,
    rateLimitPerMinute: 5,
    rateLimitPerHour: 60,
    rateLimitPerDay: 100,
    maxConcurrentOpenAiCalls: 2,
    maxInputChars: 1000,
    model: "gpt-5.4",
    maxOutputTokens: 9000,
    reasoningEffort: "low",
    serviceTier: "priority",
    pricing: {
      inputPer1M: 0.25,
      cachedInputPer1M: 0.025,
      outputPer1M: 2,
    },
  };

  const aiDocsPrompt: AiDocsPrompt = {
    content: "Runner docs body",
    version: "v-test",
    filePath: "/virtual/COMPACT_GUIDE.md",
  };

  return {
    appConfig,
    aiDocsPrompt,
    openAiSemaphore: new Semaphore(appConfig.maxConcurrentOpenAiCalls),
    budgetLedger: createBudgetLedger(
      createBudgetLedgerState(),
      appConfig.dailyBudgetUsd,
      appConfig.pricing,
      { perMinute: 5, perHour: 60, perDay: 100 },
    ),
  };
}

function createOpenAiClientMock(responsesCreate: jest.Mock): OpenAiClientDeps {
  return {
    responses: {
      create: responsesCreate as never,
    },
  } as unknown as OpenAiClientDeps;
}

describe("askRunner task", () => {
  test("uses mocked OpenAI responses for non-streaming requests", async () => {
    const responsesCreate = jest.fn(async () => ({
      output_text: "# Answer",
      model: "gpt-5.4",
      usage: { input_tokens: 120, output_tokens: 45 },
    }));
    const deps: AskRunnerDeps = {
      ...createDeps(),
      openAiClient: createOpenAiClientMock(responsesCreate),
    };

    const result = await askRunnerTask.run(
      { query: "Explain lifecycle", ip: "127.0.0.1" },
      deps,
    );

    expect(responsesCreate).toHaveBeenCalledTimes(1);
    expect(responsesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-5.4",
        prompt_cache_key: "ask-runner:gpt-5.4:v-test",
      }),
      { signal: expect.any(AbortSignal) },
    );
    expect(result).toEqual({
      markdown: "# Answer",
      model: "gpt-5.4",
      usage: { input_tokens: 120, output_tokens: 45 },
      aiDocsVersion: "v-test",
    });
  });

  test("uses mocked OpenAI responses for streaming requests", async () => {
    const writer = {
      write: jest.fn(async (_chunk: string) => undefined),
    };

    async function* streamEvents() {
      yield { type: "response.output_text.delta", delta: "# Answer" };
      yield { type: "response.output_text.delta", delta: "\n\nStream" };
      yield {
        type: "response.completed",
        response: {
          model: "gpt-5.4",
          usage: { input_tokens: 220, output_tokens: 60 },
        },
      };
    }

    const responsesCreate = jest.fn(async () => streamEvents());
    const deps: AskRunnerDeps = {
      ...createDeps(),
      openAiClient: createOpenAiClientMock(responsesCreate),
    };

    const result = await streamAskRunnerTask.run(
      { query: "Explain lifecycle", ip: "127.0.0.1", writer },
      deps,
    );

    expect(responsesCreate).toHaveBeenCalledTimes(1);
    expect(responsesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-5.4",
        stream: true,
      }),
      { signal: expect.any(AbortSignal) },
    );
    expect(writer.write).toHaveBeenNthCalledWith(
      1,
      "# Answer",
      expect.any(AbortSignal),
    );
    expect(writer.write).toHaveBeenNthCalledWith(
      2,
      "\n\nStream",
      expect.any(AbortSignal),
    );
    expect(result).toEqual({
      model: "gpt-5.4",
      usage: { input_tokens: 220, output_tokens: 60 },
      aiDocsVersion: "v-test",
    });
  });

  test("holds the permit through stream cleanup and cancels queued requests before spend", async () => {
    const gate = new EventEmitter();
    const started = once(gate, "started");
    const release = once(gate, "release");
    async function* events() {
      gate.emit("started");
      await release;
      yield {
        type: "response.completed",
        response: { model: "gpt-5.4", output_text: "# Answer", usage: null },
      };
    }

    const responsesCreate = jest.fn(async () => events());
    const deps: AskRunnerDeps = {
      ...createDeps(),
      openAiClient: createOpenAiClientMock(responsesCreate),
      openAiSemaphore: new Semaphore(1),
    };
    const input = {
      query: "Explain lifecycle",
      ip: "127.0.0.1",
      writer: { write: async () => {} },
    };
    const day = dayKey(new Date());
    const first = streamAskRunnerTask.run(input, deps);
    await started;

    const controller = new AbortController();
    const queued = expect(
      streamAskRunnerTask.run({ ...input, signal: controller.signal }, deps),
    ).rejects.toThrow(/aborted/i);
    try {
      expect(deps.openAiSemaphore.getWaitingCount()).toBe(1);
      expect(deps.budgetLedger.getSnapshot(day)).toMatchObject({
        spentUsd: 0,
        requestCount: 0,
      });
      expect(deps.budgetLedger.getSnapshot(day).remainingUsd).toBeLessThan(5);
      await expect(streamAskRunnerTask.run(input, deps)).rejects.toThrow(
        /Too many requests are waiting/,
      );
    } finally {
      controller.abort();
      gate.emit("release");
      await first;
    }
    await queued;

    expect(responsesCreate).toHaveBeenCalledTimes(1);
    expect(deps.openAiSemaphore.getAvailablePermits()).toBe(1);
    expect(deps.budgetLedger.getSnapshot(day).requestCount).toBe(1);
  });

  test("settles known usage from a failed stream before returning the error", async () => {
    async function* events() {
      yield {
        type: "response.failed",
        response: {
          model: "gpt-5.4",
          error: { message: "provider failed" },
          usage: { input_tokens: 40, output_tokens: 20 },
        },
      };
    }

    const deps: AskRunnerDeps = {
      ...createDeps(),
      openAiClient: createOpenAiClientMock(jest.fn(async () => events())),
    };

    await expect(
      streamAskRunnerTask.run(
        {
          query: "Explain lifecycle",
          ip: "127.0.0.1",
          writer: { write: async () => {} },
        },
        deps,
      ),
    ).rejects.toThrow(/provider failed/);

    expect(deps.budgetLedger.getSnapshot(dayKey(new Date()))).toMatchObject({
      spentUsd: 0.00005,
      requestCount: 1,
    });
  });

  test("charges the reserved estimate when an active stream is cancelled without usage", async () => {
    const controller = new AbortController();
    async function* events() {
      yield { type: "response.output_text.delta", delta: "# Answer" };
    }
    const deps: AskRunnerDeps = {
      ...createDeps(),
      openAiClient: createOpenAiClientMock(jest.fn(async () => events())),
    };
    const day = dayKey(new Date());
    let remainingWithReservation: number | undefined;

    await expect(
      streamAskRunnerTask.run(
        {
          query: "Explain lifecycle",
          ip: "127.0.0.1",
          signal: controller.signal,
          writer: {
            write: async (_chunk, signal) => {
              remainingWithReservation =
                deps.budgetLedger.getSnapshot(day).remainingUsd;
              controller.abort();
              expect(signal.aborted).toBe(true);
            },
          },
        },
        deps,
      ),
    ).rejects.toThrow(/aborted/i);

    const snapshot = deps.budgetLedger.getSnapshot(day);
    expect(snapshot.spentUsd).toBeGreaterThan(0);
    expect(snapshot.remainingUsd).toBe(remainingWithReservation);
    expect(snapshot.requestCount).toBe(1);
  });

  test("throws when mocked OpenAI returns an empty answer", async () => {
    const responsesCreate = jest.fn(async () => ({
      output_text: "   ",
      model: "gpt-5.4",
      usage: null,
    }));
    const deps: AskRunnerDeps = {
      ...createDeps(),
      openAiClient: createOpenAiClientMock(responsesCreate),
    };

    await expect(
      askRunnerTask.run({ query: "Explain lifecycle", ip: "127.0.0.1" }, deps),
    ).rejects.toMatchObject({ id: invalidQueryError.id });
  });
});
