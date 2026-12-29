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
import {
  reportCall,
  reportFailedCall,
} from "@/api/features/proxy/proxy.telemetry";
import type { ProxyRequestContext } from "@/api/features/proxy/proxy.types";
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

describe("answers that are not a plain finished text", () => {
  const encoder = new TextEncoder();
  const sse = (...events: unknown[]) =>
    events
      .map((event) =>
        typeof event === "string" ? event : `data: ${JSON.stringify(event)}`,
      )
      .join("\n\n");

  async function report(
    chunks: string[],
    ctx: Partial<ProxyRequestContext> = {},
    failure?: Error,
  ) {
    const queue = [...chunks];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = queue.shift();
        if (next !== undefined) controller.enqueue(encoder.encode(next));
        else if (failure) controller.error(failure);
        else controller.close();
      },
    });
    await reportCall(stream, {
      traceId: "t",
      startTime: performance.now(),
      method: "POST",
      path: "/v1/chat/completions",
      requestBody: '{"model":"gpt-5.2"}',
      contentType: "application/json",
      responseContentType: "text/event-stream",
      isStreaming: true,
      statusCode: 200,
      latencyMs: 1,
      provider: "openai",
      ...ctx,
    });
    return lines("llm_call")[0];
  }

  const json = { isStreaming: false, responseContentType: "application/json" };
  const usage = { prompt_tokens: 1000, completion_tokens: 100 };

  test("an upstream drop is an error with an unknown cost", async () => {
    const entry = await report(
      [sse({ model: "gpt-5.2", choices: [{ delta: { content: "meia" } }] })],
      {},
      new Error("reset"),
    );
    expect(entry).toMatchObject({
      interrupted: true,
      is_error: true,
      unpriced: true,
      error: "Upstream connection dropped",
    });
    expect(contentOf("output")).toBe("meia");
  });

  test("a consumer that leaves is logged, not counted as an error", async () => {
    const entry = await report(
      [],
      { clientSignal: AbortSignal.abort() },
      new Error("aborted"),
    );
    expect(entry).toMatchObject({
      interrupted: true,
      is_error: false,
      unpriced: true,
    });
  });

  test("keeps the final usage of a stream over the size limit", async () => {
    config.telemetryMaxBodyBytes = 200;
    const filler = sse({ choices: [{ delta: { content: "x".repeat(150) } }] });
    const entry = await report([
      ...Array(1000).fill(`${filler}\n\n`),
      sse({ model: "gpt-5.2", choices: [], usage }),
    ]);
    config.telemetryMaxBodyBytes = original.telemetryMaxBodyBytes;
    expect(entry).toMatchObject({
      truncated: true,
      cost_usd: 0.00315,
      unpriced: false,
    });
  });

  test("a served answer without usage is flagged", async () => {
    const entry = await report(["{"], json);
    expect(entry).toMatchObject({ unpriced: true, is_error: false });
  });

  test("reads the responses API stream", async () => {
    const entry = await report([
      sse(
        { type: "response.output_text.delta", delta: "oi" },
        {
          type: "response.completed",
          response: {
            model: "gpt-5.2",
            output: [{ type: "function_call", name: "buscar" }],
            usage: { input_tokens: 1000, output_tokens: 100 },
          },
        },
      ),
    ]);
    expect(entry?.cost_usd).toBe(0.00315);
    expect(contentOf("output")).toContain("buscar");
  });

  test("reading a stored answer is not billed again", async () => {
    const body = JSON.stringify({ model: "gpt-5.2", usage });
    const entry = await report([body], { ...json, method: "GET" });
    expect(entry?.unpriced).toBe(false);
    expect(entry?.cost_usd).toBeUndefined();
    expect(entry?.input_tokens).toBeUndefined();
  });

  test.each([
    ["openai", sse({ error: { message: "overloaded" } })],
    [
      "anthropic",
      'event: error\ndata: {"error":{"type":"overloaded_error","message":"overloaded"}}',
    ],
    ["gemini", sse({ error: { message: "overloaded" } })],
  ] as const)("an error inside a 200 stream: %s", async (provider, body) => {
    expect(await report([body], { provider })).toMatchObject({
      status: 200,
      is_error: true,
      error: "overloaded",
    });
  });

  const args = '{"cidade":"Bauru"}';
  test.each([
    [
      "openai stream",
      "openai",
      {},
      sse(
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "c1",
                    function: { name: "buscar", arguments: '{"cidade":' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"Bauru"}' } }],
              },
            },
          ],
        },
      ),
    ],
    [
      "openai json with text",
      "openai",
      json,
      JSON.stringify({
        choices: [
          {
            message: {
              content: "um momento",
              tool_calls: [
                { id: "c1", function: { name: "buscar", arguments: args } },
              ],
            },
          },
        ],
      }),
    ],
    [
      "anthropic stream",
      "anthropic",
      {},
      [
        'event: content_block_start\ndata: {"index":1,"content_block":{"type":"tool_use","id":"c1","name":"buscar"}}',
        'event: content_block_delta\ndata: {"index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"cidade\\":\\"Bauru\\"}"}}',
      ].join("\n\n"),
    ],
    [
      "gemini array",
      "gemini",
      json,
      JSON.stringify([
        {
          candidates: [
            {
              content: {
                parts: [
                  { functionCall: { name: "buscar", args: JSON.parse(args) } },
                ],
              },
            },
          ],
        },
      ]),
    ],
  ] as const)("logs tool calls: %s", async (_, provider, ctx, body) => {
    await report([body], { ...ctx, provider });
    const output = JSON.parse(contentOf("output"));
    expect(output.tool_calls).toHaveLength(1);
    const [toolCall] = output.tool_calls;
    expect(toolCall.name).toBe("buscar");
    const parsed =
      typeof toolCall.arguments === "string"
        ? JSON.parse(toolCall.arguments)
        : toolCall.arguments;
    expect(parsed).toEqual({ cidade: "Bauru" });
  });

  test.each([
    ["flex request", { service_tier: "flex" }, {}],
    ["priority answer", {}, { service_tier: "priority" }],
    ["paid tool", { tools: [{ type: "web_search_preview" }] }, {}],
    ["search model", { web_search_options: {} }, {}],
  ])("another rate is not guessed: %s", async (_, request, answer) => {
    const body = JSON.stringify({ model: "gpt-5.2", usage, ...answer });
    const requestBody = JSON.stringify({ model: "gpt-5.2", ...request });
    const entry = await report([body], { ...json, requestBody });
    expect(entry?.cost_usd).toBeUndefined();
    expect(entry).toMatchObject({ unpriced: true, input_tokens: 1000 });
  });

  test("the tier that served the call wins over the requested one", async () => {
    const entry = await report(
      [sse({ model: "gpt-5.2", service_tier: "default", choices: [], usage })],
      {
        requestBody:
          '{"service_tier":"priority","tools":[{"type":"function"}]}',
      },
    );
    expect(entry).toMatchObject({ cost_usd: 0.00315, unpriced: false });
  });

  test.each([
    "/v1/chat/completions/chatcmpl-1",
    "/v1/threads/t1/runs/r1",
    "/v1/responses/r1/cancel",
    "/v1/batches/b1/cancel",
  ])("a management POST is not billed: %s", async (path) => {
    const body = JSON.stringify({ model: "gpt-5.2", usage });
    const entry = await report([body], { ...json, path });
    expect(entry?.unpriced).toBe(false);
    expect(entry?.cost_usd).toBeUndefined();
    expect(entry?.input_tokens).toBeUndefined();
  });

  test.each([
    "/v1/responses",
    "/v1/embeddings",
    "/v1/audio/transcriptions",
    "/deepseek/v1/chat/completions",
    "/v1/threads/t1/runs",
    "/v1beta/models/gemini-x:streamGenerateContent",
  ])("a generating POST without usage is flagged: %s", async (path) => {
    expect((await report(["{}"], { ...json, path }))?.unpriced).toBe(true);
  });

  test.each([
    [
      "completions",
      sse({ choices: [{ text: "o" }] }, { choices: [{ text: "i" }] }),
    ],
    [
      "transcription",
      sse(
        { type: "transcript.text.delta", delta: "o" },
        { type: "transcript.text.delta", delta: "i" },
        { type: "transcript.text.done", text: "oi" },
      ),
    ],
  ])("logs the streamed text of %s", async (_, body) => {
    await report([body]);
    expect(contentOf("output")).toBe("oi");
  });

  test("an answer no parser knows is logged as it came", async () => {
    await report([sse({ choices: [{ delta: { refusal: "não posso" } }] })]);
    expect(contentOf("output")).toContain("não posso");
  });

  test("keeps the usage of a JSON answer over the size limit", async () => {
    config.telemetryMaxBodyBytes = 200;
    const entry = await report(
      [
        '{"data":[',
        ...Array(500).fill(`{"embedding":[${"0.1,".repeat(99)}0.1]},`),
        '{"embedding":[1]}],"model":"text-embedding-3-large","usage":{"prompt_tokens":1000000,"total_tokens":1000000}}',
      ],
      {
        ...json,
        path: "/v1/embeddings",
        requestBody: '{"model":"text-embedding-3-large"}',
      },
    );
    config.telemetryMaxBodyBytes = original.telemetryMaxBodyBytes;
    expect(entry).toMatchObject({ cost_usd: 0.13, unpriced: false });
  });

  test("a cut answer does not carry its image to the log", async () => {
    await report([`{"data":[{"b64_json":"${"A".repeat(5000)}`], {
      ...json,
      path: "/v1/images/generations",
    });
    expect(contentOf("output")).toBe(
      '{"data":[{"b64_json":"[binary, 5000 base64 chars]',
    );
  });

  test("a cut stream keeps the clean start of the answer", async () => {
    config.telemetryMaxBodyBytes = 200;
    const chunk = (content: string) =>
      `${sse({ choices: [{ delta: { content } }] })}\n\n`;
    const entry = await report([
      chunk("inicio"),
      ...Array(1000).fill(chunk("x".repeat(150))),
      chunk("fim"),
      sse({ model: "gpt-5.2", service_tier: "flex", choices: [], usage }),
    ]);
    config.telemetryMaxBodyBytes = original.telemetryMaxBodyBytes;
    expect(contentOf("output")).toBe("inicio");
    expect(entry).toMatchObject({ unpriced: true, input_tokens: 1000 });
  });

  test("an unknown endpoint that reports usage is never silent", async () => {
    const body = JSON.stringify({ model: "novo", usage });
    const entry = await report([body], { ...json, path: "/v1/novidade" });
    expect(entry).toMatchObject({ unpriced: true, input_tokens: 1000 });
  });

  test.each([
    ["/v1/threads/t1/messages", false],
    ["/v1/fine_tuning/jobs", false],
    ["/v1/messages/count_tokens", false],
    ["/v1beta/models/gemini-x:countTokens", false],
    ["/v1/messages", true],
    ["/v1/videos/v1/remix", true],
    ["/v1/threads/t1/runs/r1/submit_tool_outputs", true],
    ["/v1beta/interactions", true],
    ["/v1beta/models/gemini-x:batchGenerateContent", true],
  ])("without usage, %s is a gap: %p", async (path, unpriced) => {
    expect((await report(["{}"], { ...json, path }))?.unpriced).toBe(unpriced);
  });

  test("a healthy job with an empty error is not a failure", async () => {
    for (const error of [{}, { code: null, message: null }]) {
      const entry = await report([JSON.stringify({ error })], {
        ...json,
        path: "/v1/fine_tuning/jobs",
      });
      expect(entry).toMatchObject({ is_error: false, unpriced: false });
      info.mockClear();
    }
  });

  test("keeps the message of a Gemini error sent as an array", async () => {
    const entry = await report(['[{"error":{"message":"quota"}}]'], {
      ...json,
      provider: "gemini",
      statusCode: 429,
    });
    expect(entry).toMatchObject({ is_error: true, error: "quota" });
  });

  test.each([
    ["client gone", true, false, false, true],
    ["timeout", false, true, true, true],
    ["refused", false, false, true, false],
  ])("no headers: %s", (_, gone, isTimeout, isError, unpriced) => {
    reportFailedCall({
      traceId: "t",
      startTime: performance.now(),
      method: "POST",
      path: "/v1/chat/completions",
      requestBody: '{"model":"gpt-5.2"}',
      provider: "openai",
      clientSignal: gone ? AbortSignal.abort() : undefined,
      isTimeout,
      error: "x",
    });
    expect(lines("llm_call")[0]).toMatchObject({ is_error: isError, unpriced });
  });

  test("Gemini: model from the URL and no embedding vectors", async () => {
    const entry = await report(['{"embedding":{"values":[0.1]}}'], {
      ...json,
      provider: "gemini",
      requestBody: "{}",
      path: "/v1beta/models/gemini-x:embedContent",
    });
    expect(entry?.model).toBe("gemini-x");
    expect(contentOf("output")).toBe("");
  });

  test("binary answers stay out of the log", async () => {
    await report(["\u0000binary"], {
      isStreaming: false,
      responseContentType: "audio/mpeg",
      path: "/v1/audio/speech",
    });
    expect(contentOf("output")).toBe("");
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
    // Decoded one by one, as a log collector does
    const decoded = parts.map((part) => Buffer.from(part, "utf8").toString());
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
