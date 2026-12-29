import { describe, expect, test } from "bun:test";
import {
  computeCostUsd,
  normalizeUsage,
  parseModelPrices,
} from "@/api/lib/pricing";

describe("normalizeUsage", () => {
  test("splits cached tokens out of the chat completions prompt", () => {
    expect(
      normalizeUsage(
        {
          prompt_tokens: 26536,
          completion_tokens: 118,
          prompt_tokens_details: { cached_tokens: 26112 },
        },
        "openai",
      ),
    ).toMatchObject({
      inputTokens: 424,
      cachedInputTokens: 26112,
      outputTokens: 118,
    });
  });

  test("reads the responses API shape", () => {
    expect(
      normalizeUsage(
        {
          input_tokens: 100,
          output_tokens: 7,
          input_tokens_details: { cached_tokens: 40 },
        },
        "openai",
      ),
    ).toMatchObject({
      inputTokens: 60,
      cachedInputTokens: 40,
      outputTokens: 7,
    });
  });

  test("Anthropic input_tokens already excludes the cache", () => {
    expect(
      normalizeUsage(
        {
          input_tokens: 10,
          cache_read_input_tokens: 90,
          cache_creation_input_tokens: 5,
          output_tokens: 3,
        },
        "anthropic",
      ),
    ).toMatchObject({
      inputTokens: 10,
      cachedInputTokens: 90,
      cacheWriteTokens: 5,
      cacheWrite1hTokens: 0,
      outputTokens: 3,
    });
  });

  test("Gemini thinking tokens count as output", () => {
    expect(
      normalizeUsage(
        {
          promptTokenCount: 50,
          cachedContentTokenCount: 20,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 6,
        },
        "gemini",
      ),
    ).toMatchObject({
      inputTokens: 30,
      cachedInputTokens: 20,
      outputTokens: 10,
    });
  });
});

describe("computeCostUsd", () => {
  const usage = {
    inputTokens: 424,
    cachedInputTokens: 26112,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 118,
    audioSeconds: 0,
  };

  test("prices a dated model as its undated name", () => {
    expect(computeCostUsd("gpt-5.2-2025-12-11", usage, {})).toBeCloseTo(
      0.0069636,
      9,
    );
  });

  test("an override wins over the default price", () => {
    expect(
      computeCostUsd("gpt-5.2-2025-12-11", usage, {
        "gpt-5.2": { input: 0, cachedInput: 0, output: 1 },
      }),
    ).toBeCloseTo(0.000118, 9);
  });

  test("an unknown model has no cost instead of zero", () => {
    expect(computeCostUsd("some-new-model", usage, {})).toBeNull();
  });

  test("a bucket without a price voids the cost instead of undercounting", () => {
    expect(computeCostUsd("m", usage, { m: { input: 1 } })).toBeNull();
  });

  test("prices audio by the minute", () => {
    const audio = normalizeUsage({ type: "duration", seconds: 30 }, "openai");
    expect(computeCostUsd("whisper-1", audio, {})).toBeCloseTo(0.003, 9);
  });
});

describe("parseModelPrices", () => {
  test("accepts empty and valid input", () => {
    expect(parseModelPrices(undefined)).toEqual({});
    expect(parseModelPrices('{"m":{"input":1,"output":2}}')).toEqual({
      m: { input: 1, output: 2 },
    });
  });

  test.each([
    "not json",
    "[]",
    '{"m":{}}',
    '{"m":{"input":"1"}}',
    '{"m":{"inputs":1}}',
    '{"m":{"input":-1}}',
  ])("rejects %s", (raw) => {
    expect(() => parseModelPrices(raw)).toThrow();
  });
});

describe("cache writes", () => {
  const usage = normalizeUsage(
    {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 3_000_000,
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
    },
    "anthropic",
  );

  test("the one-hour cache has its own price", () => {
    const m = { input: 1, cacheWrite: 1.25, cacheWrite1h: 2 };
    expect(computeCostUsd("m", usage, { m })).toBe(4.5);
  });

  test("a missing price is unknown, not the input price", () => {
    expect(
      computeCostUsd("m", usage, { m: { input: 1, cacheWrite: 1.25 } }),
    ).toBeNull();
    expect(computeCostUsd("m", usage, { m: { input: 1 } })).toBeNull();
  });
});
