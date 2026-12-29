import { Buffer } from "node:buffer";
import type {
  ParsedResponse,
  ProxyRequestContext,
} from "@/api/features/proxy/proxy.types";
import logger from "@/api/lib/logger";
import {
  computeCostUsd,
  isStandardRate,
  normalizeUsage,
} from "@/api/lib/pricing";
import config from "@/config";

// NOTE: Docker splits a log line at 16 KB and collectors do not join the pieces
// back, so every line has to stay under that, pino's own fields included.
const MAX_PART_BYTES = 12_000;
const MAX_METADATA_BYTES = 2_000;
const MAX_FIELD_CHARS = 200;
const MAX_ERROR_CHARS = 500;
const MIN_BINARY_CHARS = 1_000;

function clip(value: string | null | undefined, max: number) {
  return value ? value.slice(0, max) : undefined;
}

function encodedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "");
}

/** Splits text so that each part, JSON-encoded, fits in one log line. */
export function splitForLog(text: string, maxBytes = MAX_PART_BYTES): string[] {
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let size = maxBytes;
    let part = text.slice(offset, offset + size);
    while (encodedBytes(part) > maxBytes) {
      size = Math.floor(size / 2);
      part = text.slice(offset, offset + size);
    }
    // Each part is decoded on its own, so a surrogate pair cannot be cut.
    if (
      part.length > 1 &&
      offset + part.length < text.length &&
      /[\uD800-\uDBFF]$/.test(part)
    ) {
      part = part.slice(0, -1);
    }
    parts.push(part);
    offset += part.length;
  }
  return parts;
}

/** Replaces inline images, audio and files with a note of their size. */
export function omitBinary(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.length < MIN_BINARY_CHARS) return value;
    const dataUrl = value.match(/^data:([^;,]{1,100})[^,]{0,100};base64,/);
    if (dataUrl) return `[${dataUrl[1]}, ${value.length} base64 chars]`;
    // Also inside a longer text, such as a JSON answer cut by the size limit.
    return value.replace(
      /[A-Za-z0-9+/_-]{1000,}={0,2}/g,
      (match) => `[binary, ${match.length} base64 chars]`,
    );
  }
  if (Array.isArray(value)) return value.map(omitBinary);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, omitBinary(item)]),
    );
  }
  return value;
}

function logContent(callId: string, kind: "input" | "output", value: unknown) {
  if (value === undefined || value === null) return;
  const clean = omitBinary(value);
  const text = typeof clean === "string" ? clean : JSON.stringify(clean);
  const parts = splitForLog(text);
  parts.forEach((part, index) => {
    logger.info(
      {
        event: "llm_content",
        call_id: callId,
        kind,
        part: index + 1,
        parts: parts.length,
        text: part,
      },
      "llm content",
    );
  });
}

function requestedModel(input: unknown, path: string): string | null {
  const model = (input as { model?: unknown } | undefined)?.model;
  if (typeof model === "string") return model;
  // Gemini names the model in the URL
  return path.match(/\/models\/([^:/]+):/)?.[1] ?? null;
}

// The catch-all also forwards reads and management calls. These endpoints bill.
const GENERATES =
  /\/(chat\/completions|completions|responses|responses\/compact|embeddings|rerank|audio\/(speech|transcriptions|translations)|images\/(generations|edits|variations)|videos|videos\/(edits|extensions)|videos\/[^/]+\/remix|threads\/([^/]+\/)?runs|threads\/[^/]+\/runs\/[^/]+\/submit_tool_outputs|batches|interactions)\/?$|(?<!\/threads\/[^/]+)\/messages\/?$|:(streamGenerateContent|generateContent|batchGenerateContent|embedContent|batchEmbedContents|asyncBatchEmbedContent|predict|predictLongRunning)$/;
// These answer with an object stored earlier, whose usage was already counted.
const STORED =
  /\/(chat\/completions|threads\/[^/]+\/runs)\/[^/]+(\/cancel)?\/?$|\/(responses|batches|interactions)\/[^/]+\/cancel\/?$/;
const EMBEDDINGS = /\/embeddings$|:(batchE|e)mbedContents?$/;

export interface CallLogEntry {
  ctx: Pick<ProxyRequestContext, "traceId" | "path"> &
    Partial<ProxyRequestContext>;
  input: unknown;
  parsed?: ParsedResponse;
  output?: unknown;
  durationMs: number;
  truncated?: boolean;
  interrupted?: boolean;
  isError: boolean;
  error?: string;
}

/**
 * Writes one `llm_call` line per request (cost, latency, tokens, error) and,
 * with CALL_LOG=content, the prompt and the answer as `llm_content` lines.
 */
export function logCall(entry: CallLogEntry): void {
  if (config.callLog === "off") return;
  const { ctx, input, parsed } = entry;
  // The consumer picks x-request-id, so two calls may share one.
  const callId = crypto.randomUUID();
  const model = parsed?.model ?? requestedModel(input, ctx.path);
  // Any other POST that reports usage is billed too, just by an unknown path.
  const generates =
    ctx.method === "POST" &&
    (GENERATES.test(ctx.path) ||
      (Boolean(parsed?.usage) && !STORED.test(ctx.path)));
  const usage = generates
    ? normalizeUsage(parsed?.usage ?? null, ctx.provider)
    : null;
  // A call cut midway carries partial usage at best.
  const isPartial = entry.interrupted || Boolean(parsed?.error);
  const cost =
    isPartial || !isStandardRate(input, parsed)
      ? null
      : computeCostUsd(model, usage, config.modelPrices);
  // With no status, the provider may still have billed a call cut while waiting.
  const wasServed =
    ctx.statusCode === undefined
      ? entry.interrupted === true
      : ctx.statusCode < 400;
  const metadata = ctx.langfuseMetadata;

  logger.info(
    {
      event: "llm_call",
      call_id: callId,
      trace_id: clip(ctx.traceId, MAX_FIELD_CHARS),
      session_id: clip(ctx.sessionId, MAX_FIELD_CHARS),
      user_id: clip(ctx.userId, MAX_FIELD_CHARS),
      provider: ctx.provider,
      method: ctx.method,
      path: clip(ctx.path, MAX_FIELD_CHARS),
      model: clip(model, MAX_FIELD_CHARS),
      status: ctx.statusCode ?? 0,
      is_error: entry.isError,
      error: clip(entry.error, MAX_ERROR_CHARS),
      is_streaming: ctx.isStreaming,
      ttfb_ms:
        ctx.latencyMs === undefined ? undefined : Math.round(ctx.latencyMs),
      duration_ms: Math.round(entry.durationMs),
      input_tokens: usage?.inputTokens,
      cached_input_tokens: usage?.cachedInputTokens,
      cache_write_tokens: usage
        ? usage.cacheWriteTokens + usage.cacheWrite1hTokens
        : undefined,
      output_tokens: usage?.outputTokens,
      audio_input_tokens: usage?.audioInputTokens,
      audio_output_tokens: usage?.audioOutputTokens,
      image_input_tokens: usage?.imageInputTokens,
      image_output_tokens: usage?.imageOutputTokens,
      cached_media_tokens: usage?.cachedMediaTokens,
      audio_seconds: usage?.audioSeconds || undefined,
      cost_usd: cost ?? undefined,
      // A served call with no cost is a gap in the total, not a free call.
      unpriced: generates && wasServed && cost === null,
      truncated: entry.truncated || undefined,
      interrupted: entry.interrupted || undefined,
      metadata:
        metadata && encodedBytes(metadata) <= MAX_METADATA_BYTES
          ? metadata
          : undefined,
    },
    "llm call",
  );

  if (config.callLog !== "content") return;
  logContent(callId, "input", input);
  // Embedding vectors are large and nobody reads them.
  if (!EMBEDDINGS.test(ctx.path) || entry.isError) {
    logContent(callId, "output", entry.output);
  }
}
