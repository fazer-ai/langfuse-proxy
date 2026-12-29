import type { ParsedResponse } from "@/api/features/proxy/proxy.types";

/** USD per one million tokens, or per minute of audio. */
export interface ModelPrice {
  input?: number;
  cachedInput?: number;
  cacheWrite?: number;
  /** Anthropic one-hour cache, dearer than the five-minute one. */
  cacheWrite1h?: number;
  output?: number;
  audioInput?: number;
  audioOutput?: number;
  imageInput?: number;
  imageOutput?: number;
  audioMinute?: number;
}

export interface TokenUsage {
  /** Input tokens billed at full price: cached reads and cache writes are apart. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  /** Includes reasoning tokens. */
  outputTokens: number;
  /** Tokens billed at a rate of their own, not counted in the ones above. */
  audioInputTokens?: number;
  audioOutputTokens?: number;
  imageInputTokens?: number;
  imageOutputTokens?: number;
  /** Cached audio or image: no key prices them, so the cost is unknown. */
  cachedMediaTokens?: number;
  audioSeconds: number;
}

const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "gpt-4o": { input: 2.5, cachedInput: 1.25, output: 10 },
  "gpt-4o-2024-05-13": { input: 5, output: 15 },
  "gpt-4o-mini": { input: 0.15, cachedInput: 0.075, output: 0.6 },
  "gpt-4.1": { input: 2, cachedInput: 0.5, output: 8 },
  "gpt-4.1-mini": { input: 0.4, cachedInput: 0.1, output: 1.6 },
  "gpt-4.1-nano": { input: 0.1, cachedInput: 0.025, output: 0.4 },
  "gpt-5": { input: 1.25, cachedInput: 0.125, output: 10 },
  "gpt-5-mini": { input: 0.25, cachedInput: 0.025, output: 2 },
  "gpt-5-nano": { input: 0.05, cachedInput: 0.005, output: 0.4 },
  "gpt-5.1": { input: 1.25, cachedInput: 0.125, output: 10 },
  "gpt-5.2": { input: 1.75, cachedInput: 0.175, output: 14 },
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-5.4-nano": { input: 0.2, cachedInput: 0.02, output: 1.25 },
  "text-embedding-3-large": { input: 0.13 },
  "text-embedding-3-small": { input: 0.02 },
  "whisper-1": { audioMinute: 0.006 },
};

const PRICE_KEYS = [
  "input",
  "cachedInput",
  "cacheWrite",
  "cacheWrite1h",
  "output",
  "audioInput",
  "audioOutput",
  "imageInput",
  "imageOutput",
  "audioMinute",
];

/** Throws on malformed input: a typo here would silently misprice every call. */
export function parseModelPrices(
  raw: string | undefined,
): Record<string, ModelPrice> {
  if (!raw?.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MODEL_PRICES must be a JSON object");
  }
  for (const [model, price] of Object.entries(parsed)) {
    const valid =
      price &&
      typeof price === "object" &&
      Object.entries(price).length > 0 &&
      Object.entries(price).every(
        ([key, value]) =>
          PRICE_KEYS.includes(key) &&
          typeof value === "number" &&
          Number.isFinite(value) &&
          value >= 0,
      );
    if (!valid) throw new Error(`MODEL_PRICES: invalid price for "${model}"`);
  }
  return parsed as Record<string, ModelPrice>;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nested(usage: Record<string, unknown>, key: string, field: string) {
  return num((usage[key] as Record<string, unknown> | undefined)?.[field]);
}

/** Reads a field from whichever details object the API uses. */
function detail(
  usage: Record<string, unknown>,
  side: "input" | "output",
  field: string,
) {
  const keys =
    side === "input"
      ? ["prompt_tokens_details", "input_tokens_details", "input_token_details"]
      : [
          "completion_tokens_details",
          "output_tokens_details",
          "output_token_details",
        ];
  return Math.max(...keys.map((key) => nested(usage, key, field)));
}

function modality(details: unknown, name: string): number {
  if (!Array.isArray(details)) return 0;
  return details
    .filter((item) => item?.modality === name)
    .reduce((total, item) => total + num(item.tokenCount), 0);
}

/** Reads the usage object of any supported provider into disjoint buckets. */
export function normalizeUsage(
  usage: ParsedResponse["usage"],
  provider: string | undefined,
): TokenUsage | null {
  if (!usage) return null;

  if (provider === "anthropic") {
    const oneHour = nested(
      usage,
      "cache_creation",
      "ephemeral_1h_input_tokens",
    );
    return {
      inputTokens: num(usage.input_tokens),
      cachedInputTokens: num(usage.cache_read_input_tokens),
      cacheWriteTokens: Math.max(
        0,
        num(usage.cache_creation_input_tokens) - oneHour,
      ),
      cacheWrite1hTokens: oneHour,
      outputTokens: num(usage.output_tokens),
      audioSeconds: 0,
    };
  }

  if (provider === "gemini") {
    // Text, image, video and document input share one rate, audio has another.
    const cached = num(usage.cachedContentTokenCount);
    const cachedAudio = modality(usage.cacheTokensDetails, "AUDIO");
    const audioIn = Math.max(
      0,
      modality(usage.promptTokensDetails, "AUDIO") - cachedAudio,
    );
    const audioOut = modality(usage.candidatesTokensDetails, "AUDIO");
    const imageOut = modality(usage.candidatesTokensDetails, "IMAGE");
    return {
      inputTokens:
        Math.max(0, num(usage.promptTokenCount) - cached - audioIn) +
        num(usage.toolUsePromptTokenCount),
      cachedInputTokens: Math.max(0, cached - cachedAudio),
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens:
        Math.max(0, num(usage.candidatesTokenCount) - audioOut - imageOut) +
        num(usage.thoughtsTokenCount),
      audioSeconds: 0,
      audioInputTokens: audioIn || undefined,
      audioOutputTokens: audioOut || undefined,
      imageOutputTokens: imageOut || undefined,
      cachedMediaTokens: cachedAudio || undefined,
    };
  }

  // OpenAI-compatible: chat completions and embeddings use prompt_tokens, the
  // responses and transcription APIs use input_tokens.
  const output = num(usage.completion_tokens) || num(usage.output_tokens);
  const audioSeconds = num(usage.seconds);
  let input = num(usage.prompt_tokens) || num(usage.input_tokens);
  // Some embedding and rerank APIs report the total alone.
  if (!input && !output && !audioSeconds) input = num(usage.total_tokens);

  const cached =
    detail(usage, "input", "cached_tokens") ||
    num(usage.prompt_cache_hit_tokens);
  const cachedDetails = ["prompt_tokens_details", "input_tokens_details"].map(
    (key) =>
      (usage[key] as Record<string, unknown> | undefined)
        ?.cached_tokens_details as Record<string, unknown> | undefined,
  );
  const cachedOf = (field: string) =>
    Math.max(...cachedDetails.map((item) => num(item?.[field])));
  const cachedAudio = cachedOf("audio_tokens");
  const cachedImage = cachedOf("image_tokens");
  const cachedMedia = cachedAudio + cachedImage;
  const audioIn = Math.max(
    0,
    detail(usage, "input", "audio_tokens") - cachedAudio,
  );
  const imageIn = Math.max(
    0,
    detail(usage, "input", "image_tokens") - cachedImage,
  );
  const audioOut = detail(usage, "output", "audio_tokens");
  const imageOut = detail(usage, "output", "image_tokens");
  return {
    inputTokens: Math.max(0, input - cached - audioIn - imageIn),
    cachedInputTokens: Math.max(0, cached - cachedMedia),
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: Math.max(0, output - audioOut - imageOut),
    audioSeconds,
    audioInputTokens: audioIn || undefined,
    audioOutputTokens: audioOut || undefined,
    imageInputTokens: imageIn || undefined,
    imageOutputTokens: imageOut || undefined,
    cachedMediaTokens: cachedMedia || undefined,
  };
}

function findPrice(
  model: string,
  overrides: Record<string, ModelPrice>,
): ModelPrice | undefined {
  // gpt-5.2-2025-12-11 is priced as gpt-5.2, claude-x-20250929 as claude-x
  const undated = model.replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, "");
  return (
    overrides[model] ??
    overrides[undated] ??
    DEFAULT_PRICES[model] ??
    DEFAULT_PRICES[undated]
  );
}

type Fields = Record<string, unknown> | null | undefined;

const STANDARD_TIERS = ["standard", "default", "auto", "on_demand"];
// Tools the provider runs and charges per use, on top of the tokens.
const PAID_TOOL =
  /^(web_search|file_search|code_interpreter|code_execution|image_generation|shell|google_?(search|maps)|enterprise_?web_?search|url_?context)/i;

function hasPaidTool(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  return tools.some((tool: Fields) => {
    if (!tool || typeof tool !== "object") return false;
    // Gemini has no type: the tool is the key
    const names =
      typeof tool.type === "string" ? [tool.type] : Object.keys(tool);
    return names.some((name) => PAID_TOOL.test(name));
  });
}

/**
 * Whether the token prices alone tell the cost. False for another service tier,
 * fast mode, regional inference or a tool with a fee of its own.
 */
export function isStandardRate(
  request: unknown,
  parsed: ParsedResponse | undefined,
): boolean {
  const body = request as Fields;
  const usage = parsed?.usage;
  const tier =
    parsed?.serviceTier ??
    usage?.service_tier ??
    body?.service_tier ??
    body?.serviceTier;
  if (tier && !STANDARD_TIERS.includes(String(tier).toLowerCase()))
    return false;
  if (usage?.speed && usage.speed !== "standard") return false;
  if (usage?.inference_geo === "us") return false;
  return !(
    body?.web_search_options ||
    hasPaidTool(body?.tools) ||
    hasPaidTool((parsed?.raw as Fields)?.tools)
  );
}

/** Null when any billed bucket has no known price, never a partial sum. */
export function computeCostUsd(
  model: string | null,
  usage: TokenUsage | null,
  overrides: Record<string, ModelPrice>,
): number | null {
  if (!model || !usage) return null;
  const price = findPrice(model, overrides);
  if (!price) return null;

  const buckets: [number, number | undefined][] = [
    [usage.inputTokens / 1e6, price.input],
    [usage.cachedInputTokens / 1e6, price.cachedInput],
    [usage.cacheWriteTokens / 1e6, price.cacheWrite],
    [usage.cacheWrite1hTokens / 1e6, price.cacheWrite1h],
    [usage.outputTokens / 1e6, price.output],
    [(usage.audioInputTokens ?? 0) / 1e6, price.audioInput],
    [(usage.audioOutputTokens ?? 0) / 1e6, price.audioOutput],
    [(usage.imageInputTokens ?? 0) / 1e6, price.imageInput],
    [(usage.imageOutputTokens ?? 0) / 1e6, price.imageOutput],
    [usage.cachedMediaTokens ?? 0, undefined],
    [usage.audioSeconds / 60, price.audioMinute],
  ];
  // Usage in a shape this code does not read is a gap, not a free call.
  if (buckets.every(([quantity]) => quantity === 0)) return null;
  let total = 0;
  for (const [quantity, unitPrice] of buckets) {
    if (quantity === 0) continue;
    if (unitPrice === undefined) return null;
    total += quantity * unitPrice;
  }
  return Number(total.toFixed(9));
}
