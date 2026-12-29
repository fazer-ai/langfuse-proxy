export interface ToolCall {
  id?: string;
  name?: string;
  arguments?: unknown;
}

export interface ProxyRequestContext {
  traceId: string;
  sessionId?: string;
  userId?: string;
  langfuseTags?: string[];
  langfuseMetadata?: Record<string, string>;
  startTime: number;
  method: string;
  path: string;
  requestBody: string;
  contentType: string;
  responseContentType: string;
  isStreaming: boolean;
  statusCode: number;
  latencyMs: number;
  /** Aborts when the consumer goes away. */
  clientSignal?: AbortSignal;
  provider?: "openai" | "anthropic" | "gemini" | "deepseek";
}

export interface ParsedResponse {
  model: string | null;
  content: string | null;
  /** Raw usage object from upstream — includes token detail breakdowns */
  usage: Record<string, unknown> | null;
  raw: unknown;
  toolCalls?: ToolCall[];
  /** Tier the call was served at, when the provider says so. */
  serviceTier?: string;
  /** Failure the provider reported inside a 200 response. */
  error?: string;
}
