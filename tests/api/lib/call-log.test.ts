import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import { Elysia } from "elysia";
import { anthropicController } from "@/api/features/anthropic/anthropic.controller";
import { geminiController } from "@/api/features/gemini/gemini.controller";
import { proxyController } from "@/api/features/proxy/proxy.controller";
import { omitBinary, splitForLog } from "@/api/lib/call-log";
import logger from "@/api/lib/logger";
import config from "@/config";

type Line = Record<string, unknown>;

let upstream: ReturnType<typeof Bun.serve>;
let info: Mock<typeof logger.info>;
const original = { ...config };
const app = new Elysia()
  .use(anthropicController)
  .use(geminiController)
  .use(proxyController);

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/v1/embeddings") {
        return Response.json({
          model: "text-embedding-3-large",
          data: [{ embedding: [0.1, 0.2] }],
          usage: { prompt_tokens: 13, total_tokens: 13 },
        });
      }
      const body = (await req.json()) as { model: string; stream?: boolean };
      if (body.model === "broken") {
        return Response.json(
          { error: { message: "insufficient_quota" } },
          { status: 429 },
        );
      }
      if (body.stream) {
        return new Response(
          [
            'data: {"model":"gpt-5.2","choices":[{"delta":{"content":"olá"}}]}',
            'data: {"model":"gpt-5.2","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return Response.json({
        model: body.model,
        choices: [{ message: { content: "olá" } }],
        usage: { prompt_tokens: 1000, completion_tokens: 100 },
      });
    },
  });
  config.upstreamBaseUrl = `http://localhost:${upstream.port}`;
  config.proxyApiKey = "";
  info = spyOn(logger, "info").mockImplementation(() => {});
});

beforeEach(() => {
  info.mockClear();
  config.callLog = "content";
  config.upstreamBaseUrl = `http://localhost:${upstream.port}`;
});

afterAll(() => {
  info.mockRestore();
  upstream.stop(true);
  Object.assign(config, original);
});

function lines(event: string): Line[] {
  return info.mock.calls
    .map(([line]) => line as unknown as Line)
    .filter((line) => line?.event === event);
}

async function call(path: string, body: unknown, headers = {}) {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
  await res.text();
  for (let i = 0; i < 100 && !info.mock.calls.length; i++) await Bun.sleep(5);
  if (config.callLog === "off") await Bun.sleep(50);
  return res;
}

function contentOf(kind: string) {
  return lines("llm_content")
    .filter((line) => line.kind === kind)
    .map((line) => line.text)
    .join("");
}

const message = (content: unknown, model = "gpt-5.2") => ({
  model,
  messages: [{ role: "user", content }],
});

describe("call log", () => {
  test("writes cost, tokens and caller, with the content tied by call_id", async () => {
    await call("/v1/chat/completions", message("oi"), {
      "x-user-id": "tenant-1",
      "x-langfuse-metadata": '{"flow":"triagem"}',
    });
    const [entry] = lines("llm_call");
    expect(entry).toMatchObject({
      user_id: "tenant-1",
      model: "gpt-5.2",
      status: 200,
      is_error: false,
      input_tokens: 1000,
      output_tokens: 100,
      cost_usd: 0.00315,
      unpriced: false,
      metadata: { flow: "triagem" },
    });
    expect(JSON.parse(contentOf("input"))).toEqual(message("oi"));
    expect(contentOf("output")).toBe("olá");
    for (const line of lines("llm_content")) {
      expect(line.call_id).toBe(entry?.call_id);
    }
  });

  test("prices a streamed answer", async () => {
    await call("/v1/chat/completions", { ...message("oi"), stream: true });
    expect(lines("llm_call")[0]).toMatchObject({
      is_streaming: true,
      output_tokens: 2,
      cost_usd: 0.0000455,
    });
  });

  test("metrics mode never writes content", async () => {
    config.callLog = "metrics";
    await call("/v1/chat/completions", message("segredo"));
    expect(lines("llm_call")).toHaveLength(1);
    expect(JSON.stringify(info.mock.calls)).not.toContain("segredo");
  });

  test("off mode writes nothing", async () => {
    config.callLog = "off";
    await call("/v1/chat/completions", message("oi"));
    expect(info.mock.calls).toHaveLength(0);
  });

  test("an upstream error carries its message", async () => {
    await call("/v1/chat/completions", message("oi", "broken"));
    expect(lines("llm_call")[0]).toMatchObject({
      is_error: true,
      status: 429,
      model: "broken",
      error: "insufficient_quota",
      unpriced: false,
    });
  });

  test("flags usage of a model with no known price", async () => {
    await call("/v1/chat/completions", message("oi", "brand-new"));
    const [entry] = lines("llm_call");
    expect(entry?.unpriced).toBe(true);
    expect(entry?.cost_usd).toBeUndefined();
  });

  test("leaves embedding vectors out", async () => {
    await call("/v1/embeddings", { input: "casa" });
    expect(lines("llm_call")[0]?.cost_usd).toBe(0.00000169);
    expect(contentOf("input")).toContain("casa");
    expect(contentOf("output")).toBe("");
  });

  test.each([
    ["/v1/chat/completions", "openai"],
    ["/v1/messages", "anthropic"],
    ["/v1beta/models/x:generateContent", "gemini"],
  ])("a failed connection on %s is logged with its caller", async (path, provider) => {
    const keys = [
      "upstreamBaseUrl",
      "anthropicBaseUrl",
      "geminiBaseUrl",
    ] as const;
    for (const key of keys) config[key] = "http://localhost:1";
    const error = spyOn(logger, "error").mockImplementation(() => {});
    const res = await call(path, message("oi"), { "x-user-id": "tenant-1" });
    error.mockRestore();
    expect(res.status).toBe(502);
    expect(lines("llm_call")[0]).toMatchObject({
      is_error: true,
      status: 0,
      provider,
      user_id: "tenant-1",
      error: "Upstream connection failed",
    });
  });
});

describe("splitForLog", () => {
  test.each([
    ["quotes", '"\\\n'.repeat(20_000)],
    ["accents", "ação ".repeat(20_000)],
    ["emoji", `a${"🏠".repeat(20_000)}`],
  ])("keeps every line under the limit and loses nothing: %s", (_, text) => {
    const parts = splitForLog(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(
        12_000,
      );
    }
    const decoded = parts.map((part) => JSON.parse(JSON.stringify(part)));
    expect(decoded.join("")).toBe(text);
  });
});

describe("omitBinary", () => {
  test("replaces images and audio, keeps text", () => {
    const base64 = "QUJD".repeat(500);
    const text = "uma frase longa ".repeat(200);
    const out = omitBinary([
      { image_url: { url: `data:image/png;base64,${base64}` } },
      { input_audio: { data: base64 } },
      { text },
    ]);
    expect(JSON.stringify(out)).not.toContain(base64);
    expect(JSON.stringify(out)).toContain("image/png");
    expect(JSON.stringify(out)).toContain(text);
  });
});
