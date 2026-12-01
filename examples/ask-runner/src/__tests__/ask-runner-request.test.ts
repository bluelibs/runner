import {
  askRunnerMaxOpenAiOutputTokens,
  buildAskRunnerRequest,
  estimateProjectedCostUsd,
} from "../app/ai/ask-runner-request";

describe("ask runner request", () => {
  function request(
    maxOutputTokens: number,
    query = "Explain resource lifecycle",
  ) {
    return buildAskRunnerRequest({
      model: "gpt-5.4",
      serviceTier: "priority",
      reasoningEffort: "low",
      maxOutputTokens,
      aiDocsContent: "Runner docs",
      aiDocsVersion: "v1",
      query,
    });
  }

  test("caps max output tokens sent to OpenAI and reserved in the ledger", () => {
    const cap = askRunnerMaxOpenAiOutputTokens;
    const cappedRequest = request(cap + 5000);
    const pricing = { inputPer1M: 1, cachedInputPer1M: 0.1, outputPer1M: 2 };

    expect(cappedRequest.max_output_tokens).toBe(cap);
    expect(estimateProjectedCostUsd(cappedRequest, pricing)).toBe(
      estimateProjectedCostUsd(request(cap), pricing),
    );
  });

  test("reserves for UTF-8 bytes and rounds fractional spend up", () => {
    const pricing = { inputPer1M: 1, cachedInputPer1M: 0.1, outputPer1M: 2 };

    expect(estimateProjectedCostUsd(request(100, "é"), pricing)).toBeCloseTo(
      estimateProjectedCostUsd(request(100, "e"), pricing) + 0.000001,
      10,
    );
    expect(
      estimateProjectedCostUsd(request(1), {
        inputPer1M: 0,
        cachedInputPer1M: 0,
        outputPer1M: 0.001,
      }),
    ).toBe(0.00000001);
  });
  test("rejects a prompt outside the bundled short-context pricing envelope", () => {
    expect(() =>
      estimateProjectedCostUsd(request(100, "é".repeat(140_000)), {
        inputPer1M: 5,
        cachedInputPer1M: 0.5,
        outputPer1M: 30,
        maxRatedPromptTokens: 272_000,
      }),
    ).toThrow(/pricing tier's input limit/);
  });
});
