import { createServer } from "node:http";

/**
 * An OpenAI-compatible streaming server for demos, CI and load tests, offered as provider "mock".
 * Models: mock-fast (~MOCK_LATENCY_MS), mock-slow (4x slower), mock-flaky (every third call answers 503), fail (always 500).
 */
const base = Number(process.env.MOCK_LATENCY_MS ?? 60);
const port = Number(process.env.PORT ?? 8000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const answer = "Paris is the capital of France.".split(" ");
let calls = 0;

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") return void res.end("ok");
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
  let raw = "";
  req.on("data", (c: Buffer) => (raw += c.toString()));
  req.on("end", () => {
    void (async () => {
      let body: { model?: string; messages?: unknown[]; stream_options?: { include_usage?: boolean } };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return void res.writeHead(400).end();
      }
      const scale = body.model === "mock-slow" ? 4 : 1;
      // Jitter so percentiles differ from the mean.
      await sleep(base * scale * (0.5 + Math.random()));
      if (body.model === "fail") return void res.writeHead(500).end();
      if (body.model === "mock-flaky" && ++calls % 3 === 0) return void res.writeHead(503).end();
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = { id: "chatcmpl-mock", object: "chat.completion.chunk", model: body.model };
      for (const w of answer) {
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { content: `${w} ` } }] })}\n\n`);
        await sleep((base * scale) / 10);
      }
      const usage = { prompt_tokens: Math.ceil(JSON.stringify(body.messages ?? []).length / 4), completion_tokens: answer.length };
      if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ ...chunk, choices: [], usage })}\n\n`);
      res.end("data: [DONE]\n\n");
    })();
  });
});
server.listen(port, "0.0.0.0", () => console.log(`mock provider on :${port}`));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
