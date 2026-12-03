import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ClaudeJudge, noJudge } from "./modules/judge/judge.js";
import { configuredProviders } from "./modules/providers/catalog.js";
import { loadPriceTable } from "./modules/providers/pricing.js";
import { RunRepository } from "./modules/runs/repository.js";
import { processJob } from "./modules/runs/worker.js";
import { ScheduleRepository } from "./modules/schedules/repository.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(
  { ...config, DB_POOL_MAX: Math.min(config.DB_POOL_MAX, config.WORKER_CONCURRENCY + 2) },
  log,
  "inference-bench-worker",
);
await migrate(pool);
const repo = new RunRepository(pool);
const schedules = new ScheduleRepository(pool);
const metrics = createMetrics();
const judge = config.ANTHROPIC_API_KEY ? new ClaudeJudge(config.ANTHROPIC_API_KEY, config.JUDGE_MODEL, config.JUDGE_TIMEOUT_MS) : noJudge;
if (!judge.enabled) log.warn("ANTHROPIC_API_KEY is not set: runs complete without quality scores");
const deps = {
  repo,
  providers: configuredProviders(config),
  prices: loadPriceTable(config.PRICING_FILE),
  judge,
  metrics,
  log,
  maxAttempts: config.JOB_MAX_ATTEMPTS,
  timeoutMs: config.PROVIDER_TIMEOUT_MS,
  maxOutputTokens: config.MAX_OUTPUT_TOKENS,
};
// A lease outlives the slowest possible job (call + judge), so a live worker never loses its job to another.
const leaseMs = config.PROVIDER_TIMEOUT_MS + config.JUDGE_TIMEOUT_MS * 3 + 30_000;

let lastLoop = Date.now();
const stop = new AbortController();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    // Unhealthy if the loop has not polled for a minute (or 20 poll intervals, if longer).
    const stalled = Date.now() - lastLoop > Math.max(60_000, config.POLL_INTERVAL_MS * 20);
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

const inFlight = new Set<Promise<void>>();
let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Stop claiming, let in-flight calls finish and record their results, then release resources.
  // Jobs cut off by the deadline keep their lease and are picked up again once it expires.
  async () => {
    stop.abort();
    await loopDone;
    await Promise.allSettled(inFlight);
  },
  () => closeServer(health),
  () => pool.end(),
]);

async function tick() {
  const started = await schedules.startDue(config.MAX_JOBS_PER_RUN);
  if (started.length) {
    metrics.schedulesStarted.inc(started.length);
    log.info({ runs: started }, "scheduled runs started");
  }
  const free = config.WORKER_CONCURRENCY - inFlight.size;
  const jobs = free > 0 ? await repo.claim(free, leaseMs) : [];
  for (const job of jobs) {
    const p = processJob(job, deps)
      .catch((err: unknown) => log.error({ err, jobId: job.id }, "job failed to record; it will be retried after its lease"))
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  }
  metrics.queueBacklog.set(await repo.backlog());
  return jobs.length;
}

async function loop() {
  while (!stop.signal.aborted) {
    let claimed = 0;
    try {
      claimed = await tick();
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastLoop = Date.now();
    metrics.workerLastLoop.set(lastLoop / 1000);
    // Poll again straight away while there is work and spare capacity.
    if (claimed > 0 && inFlight.size < config.WORKER_CONCURRENCY) continue;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, config.POLL_INTERVAL_MS);
      stop.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
  }
}

loopDone = loop();
await loopDone;
