export interface GeminiPart {
  text?: string;
  functionCall?: { id?: string; name?: string; args?: unknown };
}

export interface GeminiContent {
  parts: GeminiPart[];
  role: string;
}

export interface GeminiCandidate {
  content: GeminiContent;
  finishReason: string;
}

export interface GeminiUsageMetadata {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
}

export interface GeminiGenerateContentResponse {
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
  responseId?: string;
}
