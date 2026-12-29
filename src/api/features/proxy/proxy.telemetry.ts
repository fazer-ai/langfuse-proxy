import {
  parseAnthropicJSONResponse,
  parseAnthropicSSEResponse,
} from "@/api/features/anthropic/anthropic.stream";
import {
  parseGeminiJSONResponse,
  parseGeminiSSEResponse,
} from "@/api/features/gemini/gemini.stream";
import { logCall } from "@/api/lib/call-log";
import { getLangfuseClient } from "@/api/lib/langfuse";
import config from "@/config";
import {
  consumeStream,
  errorMessage,
  parseJSONResponse,
  parseSSEEvents,
  parseSSEResponse,
  usageFromTail,
} from "./proxy.stream";
import type { ParsedResponse, ProxyRequestContext } from "./proxy.types";

/** Derive modality tags from the request path and body. */
function detectTags(path: string, input: unknown): string[] {
  const tags: string[] = [];

  // Path-based detection
  if (path.includes("/audio/")) tags.push("audio");
  if (path.includes("/images/")) tags.push("vision");
  if (path.includes("/embeddings")) tags.push("embedding");

  // Content-based detection from messages array (OpenAI / Anthropic)
  if (input && typeof input === "object" && "messages" in input) {
    const messages = (input as { messages: unknown[] }).messages;
    if (Array.isArray(messages)) {
      for (const msg of messages) {
        const content = (msg as { content: unknown }).content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          const type = (part as { type: string }).type;
          // OpenAI: image_url | Anthropic: image
          if (type === "image_url" || type === "image") {
            if (!tags.includes("vision")) tags.push("vision");
          }
          // OpenAI: input_audio
          if (type === "input_audio") {
            if (!tags.includes("audio")) tags.push("audio");
          }
          // Anthropic: document (PDF, etc.)
          if (type === "document") {
            if (!tags.includes("document")) tags.push("document");
          }
        }
      }
    }
  }

  // Gemini: contents[].parts[] with inline_data or file_data
  if (input && typeof input === "object" && "contents" in input) {
    const contents = (input as { contents: unknown[] }).contents;
    if (Array.isArray(contents)) {
      for (const entry of contents) {
        const parts = (entry as { parts: unknown[] }).parts;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
          const p = part as {
            inline_data?: { mime_type: string };
            file_data?: { mime_type: string };
          };
          const mime = p.inline_data?.mime_type || p.file_data?.mime_type || "";
          if (mime.startsWith("image/")) {
            if (!tags.includes("vision")) tags.push("vision");
          }
          if (mime.startsWith("audio/")) {
            if (!tags.includes("audio")) tags.push("audio");
          }
          if (mime === "application/pdf") {
            if (!tags.includes("document")) tags.push("document");
          }
        }
      }
    }
  }

  return tags;
}

function selectParser(
  provider: string | undefined,
  isStreaming: boolean,
): (raw: string) => ParsedResponse {
  switch (provider) {
    case "anthropic":
      return isStreaming
        ? parseAnthropicSSEResponse
        : parseAnthropicJSONResponse;
    case "gemini":
      return isStreaming ? parseGeminiSSEResponse : parseGeminiJSONResponse;
    default:
      return isStreaming ? parseSSEResponse : parseJSONResponse;
  }
}

/**
 * Completes a stream cut by the size limit with what its last events say. The
 * text stays the clean start of the answer: the middle is gone.
 */
function addTail(parsed: ParsedResponse, tail: ParsedResponse): void {
  parsed.model ??= tail.model;
  parsed.serviceTier = tail.serviceTier ?? parsed.serviceTier;
  parsed.error ??= tail.error;
  if (tail.usage) parsed.usage = { ...parsed.usage, ...tail.usage };
  if (tail.raw) {
    parsed.raw = tail.raw;
    parsed.content = null;
  }
}

export async function reportCall(
  telemetryStream: ReadableStream<Uint8Array>,
  ctx: ProxyRequestContext,
): Promise<void> {
  const langfuse = getLangfuseClient();
  if (!langfuse && config.callLog === "off") {
    // Must still drain the stream to avoid backpressure on the client
    await consumeStream(telemetryStream, 0);
    return;
  }

  const { text, tail, truncated, interrupted } = await consumeStream(
    telemetryStream,
    config.telemetryMaxBodyBytes,
  );
  const totalDurationMs = performance.now() - ctx.startTime;

  const isJsonResponse =
    ctx.responseContentType.includes("application/json") || ctx.isStreaming;

  const isHttpError = ctx.statusCode >= 400;
  const parse = selectParser(ctx.provider, ctx.isStreaming);
  const parsed: ParsedResponse = isJsonResponse
    ? parse(text)
    : { model: null, content: null, usage: null, raw: null };
  if (isJsonResponse && tail) {
    if (ctx.isStreaming) addTail(parsed, parse(tail));
    else {
      parsed.usage ??= usageFromTail(tail);
      parsed.serviceTier ??= `${text}${tail}`.match(
        /"service_tier"\s*:\s*"(\w+)"/,
      )?.[1];
    }
  }

  let input: unknown;
  try {
    input = ctx.requestBody ? JSON.parse(ctx.requestBody) : undefined;
  } catch {
    /* non-JSON request body */
  }

  const isTextResponse = /^text\/(?!event-stream)/.test(
    ctx.responseContentType,
  );
  // The consumer leaving is not a failure, the upstream dropping is.
  const clientLeft = interrupted && ctx.clientSignal?.aborted === true;
  const isError =
    isHttpError || Boolean(parsed.error) || (interrupted && !clientLeft);
  const failure = isHttpError
    ? (errorMessage((parsed.raw as { error?: unknown } | null)?.error) ??
      parsed.error ??
      `HTTP ${ctx.statusCode}`)
    : (parsed.error ??
      (interrupted
        ? clientLeft
          ? "Client disconnected"
          : "Upstream connection dropped"
        : undefined));

  const output = isHttpError ? parsed.raw : (parsed.content ?? parsed.raw);

  // An answer no parser could read is logged as it came, never dropped.
  const unreadAnswer = () => {
    if (isTextResponse) return text;
    if (ctx.isStreaming) {
      const events = parseSSEEvents(text);
      return events.length > 0 ? events : undefined;
    }
    return isJsonResponse && text ? text : undefined;
  };

  logCall({
    ctx,
    input,
    parsed,
    output: parsed.toolCalls?.length
      ? { content: parsed.content, tool_calls: parsed.toolCalls }
      : (output ?? unreadAnswer()),
    durationMs: totalDurationMs,
    truncated,
    interrupted,
    isError,
    error: failure,
  });
  if (!langfuse) return;

  const tags = [...detectTags(ctx.path, input), ...(ctx.langfuseTags ?? [])];

  const trace = langfuse.trace({
    id: ctx.traceId,
    sessionId: ctx.sessionId || undefined,
    userId: ctx.userId || undefined,
    name: ctx.path,
    input,
    output,
    ...(tags.length > 0 ? { tags } : {}),
    metadata: {
      ...ctx.langfuseMetadata,
      method: ctx.method,
      statusCode: ctx.statusCode,
      isStreaming: ctx.isStreaming,
      ttfbMs: ctx.latencyMs,
      totalDurationMs,
      truncated,
    },
  });

  trace.generation({
    name: parsed.model || ctx.path,
    model: parsed.model || undefined,
    input,
    output,
    ...(isError ? { level: "ERROR" as const, statusMessage: failure } : {}),
    usageDetails: (parsed.usage as Record<string, number>) ?? undefined,
    startTime: new Date(Date.now() - totalDurationMs),
    endTime: new Date(),
    completionStartTime: new Date(Date.now() - totalDurationMs + ctx.latencyMs),
    metadata: {
      statusCode: ctx.statusCode,
      isStreaming: ctx.isStreaming,
      ttfbMs: ctx.latencyMs,
    },
  });
}

export function reportFailedCall(
  ctx: Pick<
    ProxyRequestContext,
    | "traceId"
    | "sessionId"
    | "userId"
    | "langfuseMetadata"
    | "startTime"
    | "path"
    | "requestBody"
    | "method"
    | "provider"
    | "clientSignal"
  > & { error: string; isTimeout: boolean },
): void {
  let input: unknown;
  try {
    input = JSON.parse(ctx.requestBody);
  } catch {
    /* non-JSON */
  }
  const clientLeft = ctx.clientSignal?.aborted === true;
  logCall({
    ctx,
    input,
    durationMs: performance.now() - ctx.startTime,
    interrupted: clientLeft || ctx.isTimeout,
    isError: !clientLeft,
    error: clientLeft ? "Client disconnected" : ctx.error,
  });

  const langfuse = getLangfuseClient();
  if (!langfuse) return;
  const trace = langfuse.trace({ id: ctx.traceId, name: ctx.path });
  trace.generation({
    name: ctx.path,
    input,
    statusMessage: ctx.error,
    level: "ERROR",
    startTime: new Date(Date.now() - (performance.now() - ctx.startTime)),
    endTime: new Date(),
  });
}
