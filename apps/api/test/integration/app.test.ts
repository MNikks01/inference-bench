import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import type { Judge } from "../../src/modules/judge/judge.js";
import type { Provider } from "../../src/modules/providers/catalog.js";
import { RunRepository } from "../../src/modules/runs/repository.js";
import { processJob, type WorkerDeps } from "../../src/modules/runs/worker.js";
import { ScheduleRepository } from "../../src/modules/schedules/repository.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `ibench_test_${process.pid}_${Date.now()}`;
const silent = { warn() {}, error() {} };
const config: AppDeps["config"] = {
  LOG_LEVEL: "silent",
  RATE_LIMIT_PER_MINUTE: 1000,
  RUN_RATE_LIMIT_PER_MINUTE: 1000,
  TRUST_PROXY: false,
  CORS_ORIGINS: [],
  MAX_JOBS_PER_RUN: 50,
};
const prices = { mock: { fast: { inputPerMTok: 1, outputPerMTok: 2 }, flaky: { inputPerMTok: 1, outputPerMTok: 1 } } };
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const one = <T>(xs: T[]) => xs[0]!;

describe.skipIf(!adminUrl)("benchmark API, queue and reports (Postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let repo: RunRepository;
  let key: string;
  let otherKey: string;
  let provider: Server;
  let providers: Map<string, Provider>;
  let flakyCalls = 0;
  let judgeDown = false;
  const judged: string[] = [];
  const judge: Judge = {
    enabled: true,
    score(item) {
      if (judgeDown) return Promise.reject(new Error("judge outage"));
      judged.push(item.output);
      return Promise.resolve({ score: item.reference && item.output.includes(item.reference) ? 9 : 4, reason: "checked" });
    },
  };
  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const post = (url: string, payload: object, k = key, headers: Record<string, string> = {}) =>
    inject(app, { method: "POST", url, headers: { ...auth(k), ...headers }, payload });
  const get = (url: string, k = key) => inject(app, { url, headers: auth(k) });
  const workerDeps = (over: Partial<WorkerDeps> = {}): WorkerDeps => ({
    repo,
    providers,
    prices,
    judge,
    metrics: createMetrics(),
    log: silent,
    maxAttempts: 3,
    timeoutMs: 2000,
    maxOutputTokens: 32,
    random: () => 0,
    ...over,
  });
  /** Runs the worker loop in-process until the queue is empty. */
  const drain = async (deps = workerDeps()) => {
    for (let i = 0; i < 50; i++) {
      const jobs = await repo.claim(10, 60_000);
      if (!jobs.length) return;
      await Promise.all(jobs.map((j) => processJob(j, deps)));
    }
    throw new Error("queue did not drain");
  };
  const promptSet = async (k = key): Promise<number> => {
    const res = await post(
      "/v1/prompt-sets",
      {
        name: "geo",
        prompts: [
          { input: "Capital of France?", reference: "Paris" },
          { input: "Capital of Japan?", reference: "Tokyo" },
          { input: "Say hi" },
        ],
      },
      k,
    );
    return Number(res.json().id);
  };
  const startRun = async (body: object): Promise<number> => Number((await post("/v1/runs", body)).json().id);
  const fast = [{ provider: "mock", model: "fast" }];

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    expect(await migrate(pool)).toEqual(["001_init.sql", "002_idempotency.sql"]);
    const keys = new ApiKeyRepository(pool);
    key = await keys.create("test");
    otherKey = await keys.create("other");
    repo = new RunRepository(pool);

    provider = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        const body = JSON.parse(raw) as { model: string };
        if (body.model === "broken") return void res.writeHead(500).end();
        if (body.model === "flaky" && ++flakyCalls === 1) return void res.writeHead(503).end();
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          sse({ choices: [{ delta: { content: "Paris " } }] }) +
            sse({ choices: [{ delta: { content: "is the answer" } }] }) +
            sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } }) +
            "data: [DONE]\n\n",
        );
      });
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
    const port = (provider.address() as AddressInfo).port;
    providers = new Map([["mock", { name: "mock", baseUrl: `http://127.0.0.1:${port}`, apiKey: "k" }]]);
    app = buildApp({ config, pool, providers: new Set(providers.keys()), prices, judgeEnabled: true });
  });

  afterAll(async () => {
    provider?.closeAllConnections();
    await new Promise<void>((r) => (provider ? provider.close(() => r()) : r()));
    await pool?.end();
    if (admin) {
      const db = admin;
      const connected = async () =>
        (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [dbName])).rows[0]?.n;
      await vi.waitFor(async () => expect(await connected()).toBe(0));
    }
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("reports health, readiness and metrics", async () => {
    expect((await inject(app, "/healthz")).statusCode).toBe(200);
    expect((await inject(app, "/readyz")).json()).toEqual({ status: "ready" });
    expect((await inject(app, "/metrics")).body).toContain("http_request_duration_seconds");
  });

  it("requires a valid key and validates prompt sets", async () => {
    expect((await inject(app, { method: "POST", url: "/v1/prompt-sets", payload: {} })).statusCode).toBe(401);
    expect((await post("/v1/prompt-sets", { name: "x", prompts: [] }, "ibk_wrong")).statusCode).toBe(401);
    expect((await post("/v1/prompt-sets", { name: "x", prompts: [] })).statusCode).toBe(400);
    expect((await post("/v1/prompt-sets", { name: "x", prompts: [{ input: "a".repeat(8001) }] })).statusCode).toBe(400);
    const res = await inject(app, {
      method: "POST",
      url: "/v1/prompt-sets",
      headers: { ...auth(key), "content-type": "application/json" },
      payload: "{",
    });
    expect(res.json()).toEqual({ error: "Invalid JSON body" });
    expect((await get("/v1/providers")).json()).toEqual({ judge: true, providers: [{ name: "mock", pricedModels: ["fast", "flaky"] }] });
  });

  it("stores prompt sets per key in order", async () => {
    const id = await promptSet();
    const set = (await get(`/v1/prompt-sets/${id}`)).json();
    expect(set).toMatchObject({ id, name: "geo", promptCount: 3 });
    expect(set.prompts.map((p: { position: number }) => p.position)).toEqual([1, 2, 3]);
    expect(set.prompts[2].reference).toBeNull();
    expect((await get(`/v1/prompt-sets/${id}`, otherKey)).statusCode).toBe(404);
    expect((await get("/v1/prompt-sets", otherKey)).json().promptSets).toEqual([]);
  });

  it("runs a prompt set across targets and reports latency, cost, quality and errors per target", async () => {
    const setId = await promptSet();
    expect((await post("/v1/runs", { promptSetId: setId, targets: [{ provider: "groq", model: "x" }] })).statusCode).toBe(400);
    expect((await post("/v1/runs", { promptSetId: setId, targets: fast }, otherKey)).statusCode).toBe(404);
    expect((await post("/v1/runs", { promptSetId: setId, targets: [...fast, ...fast] })).statusCode).toBe(400);

    const created = await post("/v1/runs", {
      promptSetId: setId,
      targets: [...fast, { provider: "mock", model: "broken" }, { provider: "mock", model: "unpriced" }],
    });
    expect(created.statusCode).toBe(202);
    expect(created.json()).toMatchObject({ jobs: 9, status: "queued" });
    const runId = Number(created.json().id);
    expect((await get(`/v1/runs/${runId}`)).json()).toMatchObject({ status: "queued" });

    await drain();
    const run = (await get(`/v1/runs/${runId}`)).json();
    expect(run).toMatchObject({ status: "done", promptSetName: "geo", public: false });
    expect(run.finishedAt).not.toBeNull();
    const byModel = Object.fromEntries(run.report.map((r: { model: string }) => [r.model, r]));
    expect(byModel.fast).toMatchObject({ calls: 3, succeeded: 3, failed: 0, errorRate: 0, judged: 3, totalCostUsd: 0.000054 });
    expect(byModel.fast.latencyP95Ms).toBeGreaterThanOrEqual(byModel.fast.latencyP50Ms);
    expect(byModel.fast.qualityMean).toBeCloseTo((9 + 4 + 4) / 3, 2);
    // A 500 is retried with backoff, then the job fails after the third attempt.
    expect(byModel.broken).toMatchObject({ calls: 3, succeeded: 0, failed: 3, errorRate: 1, latencyP50Ms: null, totalCostUsd: null });
    expect(byModel.unpriced).toMatchObject({ succeeded: 3, totalCostUsd: null, costPer1kCallsUsd: null });

    const results = (await get(`/v1/runs/${runId}/results?limit=3`)).json().results;
    expect(results).toHaveLength(3);
    expect(results.map((r: { position: number; model: string }) => [r.position, r.model])).toEqual([
      [1, "broken"],
      [1, "fast"],
      [1, "unpriced"],
    ]);
    expect(results[1]).toMatchObject({ output: "Paris is the answer", inputTokens: 10, outputTokens: 4, judgeScore: 9 });
    expect(results.find((r: { model: string }) => r.model === "broken")).toMatchObject({
      status: "failed",
      attempts: 3,
      error: "HTTP 500",
    });
    expect((await get(`/v1/runs/${runId}/results`, otherKey)).statusCode).toBe(404);
    expect((await get(`/v1/runs/${runId}`, otherKey)).statusCode).toBe(404);
  });

  it("retries a transient provider error and succeeds", async () => {
    flakyCalls = 0;
    const runId = await startRun({ promptSetId: await promptSet(), targets: [{ provider: "mock", model: "flaky" }] });
    await drain();
    expect((await get(`/v1/runs/${runId}`)).json().report[0]).toMatchObject({ succeeded: 3, failed: 0 });
    expect(flakyCalls).toBe(4);
  });

  it("keeps the call when the judge is down, and skips judging when the run asks", async () => {
    judgeDown = true;
    const setId = await promptSet();
    const a = await startRun({ promptSetId: setId, targets: fast });
    await drain();
    judgeDown = false;
    const results: { status: string; judgeScore: number | null; judgeReason: string }[] = (await get(`/v1/runs/${a}/results`)).json()
      .results;
    expect(results.map((r) => [r.status, r.judgeScore, r.judgeReason])).toEqual(Array(3).fill(["done", null, "judge unavailable"]));

    const before = judged.length;
    const b = await startRun({ promptSetId: setId, targets: fast, judge: false });
    await drain();
    expect(judged.length).toBe(before);
    expect((await get(`/v1/runs/${b}`)).json().report[0]).toMatchObject({ judged: 0, qualityMean: null });
  });

  it("replays a create retried with the same Idempotency-Key", async () => {
    const body = { promptSetId: await promptSet(), targets: fast };
    const headers = { "idempotency-key": "run-retry-1" };
    const first = await post("/v1/runs", body, key, headers);
    const again = await post("/v1/runs", body, key, headers);
    expect(again.json().id).toBe(first.json().id);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    const jobs = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE run_id = $1", [first.json().id]);
    expect(one(jobs.rows).n).toBe(3);
    await drain();
  });

  it("refuses runs larger than the configured limit", async () => {
    const big = await post("/v1/prompt-sets", { name: "big", prompts: Array.from({ length: 26 }, (_, i) => ({ input: `q${i}` })) });
    const res = await post("/v1/runs", {
      promptSetId: big.json().id,
      targets: [
        { provider: "mock", model: "a" },
        { provider: "mock", model: "b" },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/52 calls/);
  });

  it("publishes only public runs, as aggregates without prompts or outputs", async () => {
    const setId = await promptSet();
    const priv = await startRun({ promptSetId: setId, targets: fast });
    const pub = await startRun({ promptSetId: setId, targets: fast, public: true });
    await drain();
    expect((await inject(app, `/public/runs/${priv}`)).statusCode).toBe(404);
    const shown = await inject(app, `/public/runs/${pub}`);
    expect(shown.json()).toMatchObject({ id: pub, status: "done", report: [{ provider: "mock", model: "fast", succeeded: 3 }] });
    expect(shown.body).not.toContain("Capital of France");
    expect((await inject(app, "/public/runs")).json().runs.map((r: { id: number }) => r.id)).toEqual([pub]);
    expect((await inject(app, `/public/runs/${pub}/results`)).statusCode).toBe(404);
  });

  it("lets concurrent workers claim disjoint jobs and closes the run exactly once", async () => {
    const runId = await startRun({ promptSetId: await promptSet(), targets: [...fast, { provider: "mock", model: "unpriced" }] });
    const claims = (await Promise.all([repo.claim(2, 60_000), repo.claim(2, 60_000), repo.claim(2, 60_000)])).flat();
    expect(claims).toHaveLength(6);
    expect(new Set(claims.map((j) => j.id)).size).toBe(6);
    await Promise.all(claims.map((j) => processJob(j, workerDeps())));
    const run = await pool.query<{ status: string; finished_at: Date | null }>("SELECT status, finished_at FROM runs WHERE id = $1", [
      runId,
    ]);
    expect(one(run.rows).status).toBe("done");
    expect(one(run.rows).finished_at).not.toBeNull();
  });

  it("reclaims a job whose worker died and gives up after the attempt limit", async () => {
    const runId = await startRun({ promptSetId: await promptSet(), targets: fast });
    const first = one(await repo.claim(1, 60_000));
    expect(await repo.claim(10, 60_000)).toHaveLength(2); // the leased job is not handed out again
    await pool.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [first.id]);
    const again = await repo.claim(10, 60_000);
    expect(again.map((j) => [j.id, j.attempts])).toEqual([[first.id, 2]]);
    await processJob(one(again), workerDeps({ maxAttempts: 1 }));
    const job = await pool.query<{ status: string; error: string }>("SELECT status, error FROM jobs WHERE id = $1", [first.id]);
    expect(one(job.rows)).toEqual({ status: "failed", error: "gave up after 1 attempts" });
    await pool.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE run_id = $1 AND status = 'running'", [runId]);
    await drain();
  });

  it("fails jobs cleanly when the provider is unreachable", async () => {
    const runId = await startRun({ promptSetId: await promptSet(), targets: fast });
    const down = new Map([["mock", { name: "mock", baseUrl: "http://127.0.0.1:1", apiKey: "k" }]]);
    await drain(workerDeps({ providers: down }));
    expect((await get(`/v1/runs/${runId}`)).json()).toMatchObject({ status: "done", report: [{ failed: 3, errorRate: 1 }] });
    const err = await pool.query<{ error: string; attempts: number }>("SELECT DISTINCT error, attempts FROM jobs WHERE run_id = $1", [
      runId,
    ]);
    expect(err.rows).toEqual([{ error: "network error", attempts: 3 }]);
  });

  it("schedules re-runs, starting each due schedule once", async () => {
    const body = { promptSetId: await promptSet(), targets: fast, intervalMinutes: 60 };
    expect((await post("/v1/schedules", { ...body, intervalMinutes: 5 })).statusCode).toBe(400);
    expect((await post("/v1/schedules", body, otherKey)).statusCode).toBe(404);
    const created = await post("/v1/schedules", body);
    expect(created.statusCode).toBe(201);
    const schedules = new ScheduleRepository(pool);
    const started = (await Promise.all([schedules.startDue(50), schedules.startDue(50)])).flat();
    expect(started).toHaveLength(1);
    expect(await schedules.startDue(50)).toEqual([]);
    const next: string = (await get("/v1/schedules")).json().schedules[0].nextRunAt;
    expect(new Date(next).getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect((await get(`/v1/runs/${one(started)}`)).json().scheduleId).toBe(created.json().id);
    await drain();
    const del = (k: string) => inject(app, { method: "DELETE", url: `/v1/schedules/${created.json().id}`, headers: auth(k) });
    expect((await del(otherKey)).statusCode).toBe(404);
    expect((await del(key)).statusCode).toBe(204);
  });

  it("limits how fast one key can start runs", async () => {
    const limited = buildApp({
      config: { ...config, RUN_RATE_LIMIT_PER_MINUTE: 1 },
      pool,
      providers: new Set(["mock"]),
      prices,
      judgeEnabled: true,
    });
    const body = { promptSetId: await promptSet(), targets: fast };
    const go = (k: string) => inject(limited, { method: "POST", url: "/v1/runs", headers: auth(k), payload: body });
    expect((await go(key)).statusCode).toBe(202);
    expect((await go(key)).statusCode).toBe(429);
    expect((await go(otherKey)).statusCode).toBe(404); // another key has its own budget, then fails ownership
    await drain();
  });
});
