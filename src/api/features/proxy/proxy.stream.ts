import type { ParsedResponse, ToolCall } from "./proxy.types";

/** Usage comes in the last events, so the end is kept even past the limit. */
const TAIL_BYTES = 65_536;

export async function consumeStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{
  text: string;
  truncated: boolean;
  /** Last bytes of a truncated stream, not contiguous with `text`. */
  tail: string;
  interrupted: boolean;
}> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const tail: Uint8Array[] = [];
  let tailBytes = 0;
  let totalBytes = 0;
  let interrupted = false;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes <= maxBytes) {
        chunks.push(decoder.decode(value, { stream: true }));
      } else if (maxBytes > 0) {
        tail.push(value);
        tailBytes += value.byteLength;
        while (tail[0] && tailBytes - tail[0].byteLength >= TAIL_BYTES) {
          tailBytes -= tail[0].byteLength;
          tail.shift();
        }
      }
      // Keep reading even if truncated — must drain the tee'd stream
    }
  } catch {
    // The consumer left or the upstream dropped: report what arrived so far.
    interrupted = true;
  } finally {
    reader.releaseLock();
  }
  return {
    text: chunks.join(""),
    truncated: totalBytes > maxBytes,
    tail: Buffer.concat(tail).toString("utf8"),
    interrupted,
  };
}

export function errorMessage(error: unknown): string | undefined {
  if (!error) return undefined;
  if (typeof error === "string") return error;
  // Healthy job objects carry an `error` whose fields are all null
  if (Object.values(error).every((value) => value === null)) return undefined;
  const { message, type } = error as { message?: unknown; type?: unknown };
  if (typeof message === "string" && message) return message;
  return typeof type === "string" ? type : "Unknown error";
}

interface OpenAIToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

export function parseSSEResponse(raw: string): ParsedResponse {
  const lines = raw.split("\n");
  let model: string | null = null;
  let usage: ParsedResponse["usage"] = null;
  let error: string | undefined;
  let serviceTier: string | undefined;
  let finalResponse: unknown = null;
  const contentParts: string[] = [];
  const toolCalls = new Map<number, ToolCall & { arguments: string }>();

  for (const line of lines) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    try {
      const chunk = JSON.parse(line.slice(6));
      if (!model && chunk.model) model = chunk.model;
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.content) contentParts.push(delta.content);
      // Legacy completions
      const text = chunk.choices?.[0]?.text;
      if (typeof text === "string") contentParts.push(text);
      serviceTier =
        chunk.service_tier ?? chunk.response?.service_tier ?? serviceTier;
      for (const call of (delta?.tool_calls ?? []) as OpenAIToolCall[]) {
        const index = call.index ?? 0;
        const current = toolCalls.get(index) ?? { arguments: "" };
        toolCalls.set(index, {
          id: current.id ?? call.id,
          name: current.name ?? call.function?.name,
          arguments: current.arguments + (call.function?.arguments ?? ""),
        });
      }
      if (chunk.usage) usage = chunk.usage;
      if (chunk.error) error = errorMessage(chunk.error);

      // Responses API: typed events, with the whole object in the last one
      if (chunk.type === "error") error ??= errorMessage(chunk);
      if (
        chunk.type === "response.output_text.delta" ||
        chunk.type === "transcript.text.delta"
      ) {
        contentParts.push(chunk.delta);
      }
      if (chunk.response) {
        model ??= chunk.response.model ?? null;
        if (chunk.response.usage) usage = chunk.response.usage;
        if (chunk.response.error) error = errorMessage(chunk.response.error);
        if (/^response\.(completed|incomplete|failed)$/.test(chunk.type)) {
          finalResponse = chunk.response;
        }
      }
    } catch {
      /* skip malformed */
    }
  }

  return {
    model,
    content:
      contentParts.length > 0 && !finalResponse ? contentParts.join("") : null,
    usage,
    raw: finalResponse,
    toolCalls: [...toolCalls.values()],
    serviceTier,
    error,
  };
}

/** Every event of a stream, for answers no parser knows how to read. */
export function parseSSEEvents(raw: string): unknown[] {
  return raw.split("\n").flatMap((line) => {
    if (!line.startsWith("data: ") || line === "data: [DONE]") return [];
    try {
      return [JSON.parse(line.slice(6))];
    } catch {
      return [];
    }
  });
}

/** The usage object of a JSON answer cut by the size limit, from its end. */
export function usageFromTail(tail: string): ParsedResponse["usage"] {
  const start = [...tail.matchAll(/"usage(?:Metadata)?"\s*:\s*(?=\{)/g)].at(-1);
  if (!start) return null;
  const from = start.index + start[0].length;
  let depth = 0;
  for (let end = from; end < tail.length; end++) {
    if (tail[end] === "{") depth++;
    if (tail[end] === "}" && --depth === 0) {
      try {
        return JSON.parse(tail.slice(from, end + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function parseJSONResponse(raw: string): ParsedResponse {
  try {
    const data = JSON.parse(raw);
    const message = data.choices?.[0]?.message;
    return {
      model: data.model || null,
      content:
        message?.content ||
        (typeof data.text === "string" && data.text) ||
        null,
      usage: data.usage || null,
      raw: data,
      serviceTier: data.service_tier ?? undefined,
      toolCalls: ((message?.tool_calls ?? []) as OpenAIToolCall[]).map(
        (call) => ({
          id: call.id,
          name: call.function?.name,
          arguments: call.function?.arguments,
        }),
      ),
      error: errorMessage(data.error),
    };
  } catch {
    return { model: null, content: null, usage: null, raw: null };
  }
}
