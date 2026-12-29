import type { LevelWithSilentOrString } from "pino";
import packageInfo from "@/../package.json";
import { parseModelPrices } from "@/api/lib/pricing";

const {
  NODE_ENV,
  PORT,
  LOG_LEVEL,
  UPSTREAM_BASE_URL,
  UPSTREAM_API_KEY,
  PROXY_API_KEY,
  PROXY_TIMEOUT_MS,
  LANGFUSE_BASE_URL,
  LANGFUSE_PUBLIC_KEY,
  LANGFUSE_SECRET_KEY,
  TELEMETRY_MAX_BODY_BYTES,
  ANTHROPIC_BASE_URL,
  ANTHROPIC_API_KEY,
  ANTHROPIC_VERSION,
  GEMINI_BASE_URL,
  GEMINI_API_KEY,
  DEEPSEEK_BASE_URL,
  DEEPSEEK_API_KEY,
  CALL_LOG,
  MODEL_PRICES,
} = process.env;

const CALL_LOG_MODES = ["off", "metrics", "content"] as const;
type CallLogMode = (typeof CALL_LOG_MODES)[number];

function parseCallLog(raw: string | undefined): CallLogMode {
  const mode = (raw?.trim() || "off") as CallLogMode;
  if (!CALL_LOG_MODES.includes(mode)) {
    throw new Error(`CALL_LOG must be one of: ${CALL_LOG_MODES.join(", ")}`);
  }
  return mode;
}

const config = {
  packageInfo: {
    name: packageInfo.name,
    version: packageInfo.version,
  },
  port: PORT ? Number(PORT) : 3000,
  env: (NODE_ENV || "development") as "development" | "production",
  logLevel: (LOG_LEVEL || "info") as LevelWithSilentOrString,
  upstreamBaseUrl: UPSTREAM_BASE_URL || "https://api.openai.com",
  upstreamApiKey: UPSTREAM_API_KEY || "",
  proxyApiKey: PROXY_API_KEY || "",
  proxyTimeoutMs: PROXY_TIMEOUT_MS ? Number(PROXY_TIMEOUT_MS) : 300_000,
  langfuseBaseUrl: LANGFUSE_BASE_URL || "",
  langfusePublicKey: LANGFUSE_PUBLIC_KEY || "",
  langfuseSecretKey: LANGFUSE_SECRET_KEY || "",
  telemetryMaxBodyBytes: TELEMETRY_MAX_BODY_BYTES
    ? Number(TELEMETRY_MAX_BODY_BYTES)
    : 1_048_576,
  anthropicBaseUrl: ANTHROPIC_BASE_URL || "https://api.anthropic.com",
  anthropicApiKey: ANTHROPIC_API_KEY || "",
  anthropicVersion: ANTHROPIC_VERSION || "2023-06-01",
  geminiBaseUrl: GEMINI_BASE_URL || "https://generativelanguage.googleapis.com",
  geminiApiKey: GEMINI_API_KEY || "",
  deepseekBaseUrl: DEEPSEEK_BASE_URL || "https://api.deepseek.com",
  deepseekApiKey: DEEPSEEK_API_KEY || "",
  callLog: parseCallLog(CALL_LOG),
  modelPrices: parseModelPrices(MODEL_PRICES),
};

export default config;
