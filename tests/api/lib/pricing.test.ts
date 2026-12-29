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

describe("tokens with a rate of their own", () => {
  const m = { input: 1, cachedInput: 0.1, output: 2 };
  const gemini = {
    promptTokenCount: 1_000_000,
    promptTokensDetails: [
      { modality: "TEXT", tokenCount: 100_000 },
      { modality: "AUDIO", tokenCount: 900_000 },
    ],
    candidatesTokenCount: 1_000_000,
    candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1_000_000 }],
  };
  const openai = {
    prompt_tokens: 1_000_000,
    prompt_tokens_details: { audio_tokens: 900_000, cached_tokens: 0 },
    completion_tokens: 1_000_000,
    completion_tokens_details: { audio_tokens: 1_000_000 },
  };

  test.each([
    ["gemini", gemini, { audioInput: 3, imageOutput: 30 }, 32.8],
    ["openai", openai, { audioInput: 3, audioOutput: 30 }, 32.8],
  ] as const)("%s", (provider, usage, extra, cost) => {
    const buckets = normalizeUsage(usage, provider);
    expect(computeCostUsd("m", buckets, { m })).toBeNull();
    expect(computeCostUsd("m", buckets, { m: { ...m, ...extra } })).toBe(cost);
  });

  test("cached audio is unknown", () => {
    const buckets = normalizeUsage(
      {
        prompt_tokens: 100,
        prompt_tokens_details: {
          audio_tokens: 50,
          cached_tokens: 50,
          cached_tokens_details: { audio_tokens: 50 },
        },
      },
      "openai",
    );
    expect(buckets).toMatchObject({ inputTokens: 50, cachedInputTokens: 0 });
    expect(computeCostUsd("m", buckets, { m })).toBeNull();
  });
});

describe("usage this code does not know", () => {
  test("a lone total is input", () => {
    const usage = normalizeUsage({ total_tokens: 1_000_000 }, "openai");
    expect(computeCostUsd("m", usage, { m: { input: 0.05 } })).toBe(0.05);
  });

  test("no recognized token is unknown, never zero", () => {
    for (const provider of ["openai", "anthropic", "gemini"]) {
      const usage = normalizeUsage({ search_units: 1 }, provider);
      expect(computeCostUsd("m", usage, { m: { input: 1 } })).toBeNull();
    }
  });

  test("a compact date is priced as the undated model", () => {
    const usage = normalizeUsage({ input_tokens: 1_000_000 }, "anthropic");
    const prices = { "claude-x": { input: 3 } };
    expect(computeCostUsd("claude-x-20250929", usage, prices)).toBe(3);
  });
});
