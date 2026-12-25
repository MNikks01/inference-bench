import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configuredProviders } from "../../src/modules/providers/catalog.js";
import { complete, ProviderError } from "../../src/modules/providers/client.js";
import { costUsd, loadPriceTable } from "../../src/modules/providers/pricing.js";
import { parseEvent, SseSplitter } from "../../src/modules/providers/sse.js";

const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

describe("SSE parsing", () => {
  it("splits events across chunk boundaries and CRLF", () => {
    const s = new SseSplitter();
    expect(s.push("data: a\r\n")).toEqual([]);
    expect(s.push("\r\ndata: b\n\ndata: c")).toEqual(["data: a\n\n", "data: b\n\n"]);
  });
  it("reads content deltas and usage, including Groq's x_groq.usage", () => {
    expect(parseEvent(sse({ choices: [{ delta: { content: "Hi" } }] }))).toEqual({ text: "Hi" });
    expect(parseEvent(sse({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 5 } }))).toEqual({
      text: "",
      usage: { input: 3, output: 5 },
    });
    expect(parseEvent(sse({ choices: [], x_groq: { usage: { prompt_tokens: 1, completion_tokens: 2 } } })).usage).toEqual({
      input: 1,
      output: 2,
    });
  });
  it("treats [DONE], comments and malformed data as empty", () => {
    for (const e of ["data: [DONE]\n\n", ": keepalive\n\n", "data: {nope\n\n", sse({ choices: "x" })])
      expect(parseEvent(e)).toEqual({ text: "" });
  });
});

describe("pricing", () => {
  const table = { together: { m: { inputPerMTok: 1, outputPerMTok: 2 } } };
  it("prices input and output tokens per million", () => {
    expect(costUsd(table, "together", "m", { input: 1_000_000, output: 500_000 })).toBe(2);
  });
  it("is null for unpriced models or missing usage", () => {
    expect(costUsd(table, "together", "other", { input: 1, output: 1 })).toBeNull();
    expect(costUsd(table, "groq", "m", { input: 1, output: 1 })).toBeNull();
    expect(costUsd(table, "together", "m", { input: null, output: 1 })).toBeNull();
  });
  it("loads the bundled table and rejects a malformed one", () => {
    expect(loadPriceTable(undefined).together).toBeDefined();
    expect(() => loadPriceTable(new URL("../../package.json", import.meta.url).pathname)).toThrow();
  });
});

describe("configuredProviders", () => {
  it("offers only providers with a key, plus the mock when configured", () => {
    expect([...configuredProviders({ GROQ_API_KEY: "g" }).keys()]).toEqual(["groq"]);
    const all = configuredProviders({ TOGETHER_API_KEY: "t", OPENAI_API_KEY: "o", MOCK_PROVIDER_URL: "http://mock:8000/v1/" });
    expect([...all.keys()]).toEqual(["together", "openai", "mock"]);
    expect(all.get("mock")!.baseUrl).toBe("http://mock:8000/v1");
  });
});

describe("complete", () => {
  let server: Server;
  let base: string;
  let seen: { auth?: string; body?: Record<string, unknown> } = {};
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        seen = { auth: req.headers.authorization, body };
        const model = body.model;
        if (model === "rate-limited") return void res.writeHead(429).end();
        if (model === "bad") return void res.writeHead(400).end();
        if (model === "hang") return; // never answers
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse({ choices: [{ delta: { content: "Hello " } }] }));
        setTimeout(() => {
          res.write(sse({ choices: [{ delta: { content: "world" } }] }));
          res.end(sse({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }) + "data: [DONE]\n\n");
        }, 30);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  const provider = () => ({ name: "t", baseUrl: base, apiKey: "secret" });

  it("streams a completion and measures latency, time to first token and usage", async () => {
    const c = await complete(provider(), "m", "hi", { timeoutMs: 5000, maxTokens: 64 });
    expect(c).toMatchObject({ output: "Hello world", inputTokens: 7, outputTokens: 2 });
    expect(c.ttftMs).not.toBeNull();
    // A slow runner can delay the first chunk, shrinking the gap; only the order is certain.
    expect(c.latencyMs).toBeGreaterThan(c.ttftMs!);
    expect(seen.auth).toBe("Bearer secret");
    expect(seen.body).toMatchObject({ model: "m", stream: true, max_tokens: 64, stream_options: { include_usage: true } });
  });
  it("marks rate limits and timeouts retryable, and other 4xx not", async () => {
    const err = (model: string, timeoutMs = 5000) =>
      complete(provider(), model, "hi", { timeoutMs, maxTokens: 8 }).catch((e: unknown) => e);
    const limited = await err("rate-limited");
    expect(limited).toBeInstanceOf(ProviderError);
    expect(limited).toMatchObject({ retryable: true, message: "HTTP 429" });
    expect(await err("bad")).toMatchObject({ retryable: false, message: "HTTP 400" });
    expect(await err("hang", 100)).toMatchObject({ retryable: true, message: "timeout" });
  });
  it("treats a refused connection as a retryable network error", async () => {
    const e = await complete({ ...provider(), baseUrl: "http://127.0.0.1:1" }, "m", "hi", { timeoutMs: 2000, maxTokens: 8 }).catch(
      (x: unknown) => x,
    );
    expect(e).toMatchObject({ retryable: true, message: "network error" });
  });
});
