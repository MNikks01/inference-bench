# Inference Bench

Benchmarks open-model inference providers on the same prompts. It measures latency, time to first token, throughput and cost per provider and model, has Claude grade each answer, re-runs on a schedule and publishes the results.

![inference-bench demo](docs/demo.gif)

## Features

- **Provider adapters** for Together, Fireworks, Groq and OpenAI. All four speak the OpenAI-compatible streaming API. A provider is offered only when its key is set. A local `mock` provider (fast, slow, flaky and failing models) lets the whole stack run without keys.
- **Measurement per call:** total latency, time to first token, input and output tokens (from the provider's own usage report), and cost from `apps/api/pricing.json`.
- **Batch runs:** a run is a prompt set × up to 8 provider/model targets, at most 2,000 calls. Each call is a job in a Postgres queue that workers claim with `FOR UPDATE SKIP LOCKED`. Failed calls (429, 5xx, timeouts) are retried with jittered backoff, up to 3 attempts.
- **Report per target:** p50 and p95 latency, p50 and p95 time to first token, output tokens per second, total and average cost, mean quality score and error rate.
- **Quality judge:** Claude scores each answer from 1 to 10 against the prompt and an optional reference answer, using structured output. Without `ANTHROPIC_API_KEY`, runs complete with quality left empty. A judge outage never fails a call.
- **Scheduled re-runs** every 15 minutes to 30 days. Workers start due schedules with `SKIP LOCKED`, so replicas never start one twice.
- **Public results:** runs created with `public: true` are listed on the web app and at `/public/runs`. Only aggregates are published, never prompts or model outputs.

| Endpoint                                                                                | Auth       | Purpose                                                                       |
| --------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------- |
| `GET /v1/providers`                                                                     | Bearer key | Configured providers and priced models                                        |
| `POST /v1/prompt-sets`, `GET /v1/prompt-sets?limit=&offset=`, `GET /v1/prompt-sets/:id` | Bearer key | Prompt sets (1 to 200 prompts, each with an optional reference answer)        |
| `POST /v1/runs` (`Idempotency-Key` supported), `GET /v1/runs?limit=&offset=`            | Bearer key | Start a run (202), list your runs                                             |
| `GET /v1/runs/:id`, `GET /v1/runs/:id/results?limit=&offset=`                           | Bearer key | Run status with its report; per-call results with outputs and judge reasons   |
| `POST /v1/schedules`, `GET /v1/schedules?limit=&offset=`, `DELETE /v1/schedules/:id`    | Bearer key | Scheduled re-runs                                                             |
| `GET /public/runs?limit=&offset=`, `GET /public/runs/:id`                               | no         | Published runs and their reports                                              |
| `GET /healthz`, `/readyz`, `/metrics`                                                   | no         | Liveness, DB readiness, Prometheus (worker: `:9091/healthz`, `:9091/metrics`) |

## Run

```bash
cp .env.example .env                      # set POSTGRES_PASSWORD and any provider keys
docker compose up -d --build              # postgres, api on :3000, worker, web on :3001
docker compose exec api node dist/keys.js my-team   # prints an API key once

curl -H "authorization: Bearer ibk_..." -H "content-type: application/json" \
  -d '{"name":"capitals","prompts":[{"input":"Capital of France?","reference":"Paris"}]}' localhost:3000/v1/prompt-sets
curl -H "authorization: Bearer ibk_..." -H "content-type: application/json" \
  -d '{"promptSetId":1,"targets":[{"provider":"groq","model":"llama-3.1-8b-instant"},{"provider":"together","model":"meta-llama/Llama-3.3-70B-Instruct-Turbo"}],"public":true}' \
  localhost:3000/v1/runs
```

Without provider keys, set `MOCK_PROVIDER_URL=http://mock-provider:8000/v1` and run `docker compose --profile demo up -d --build` to benchmark the mock models.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it; each run uses its own database
pnpm --filter @inference-bench/web dev       # web on :3001, API_URL defaults to http://localhost:3000
k6 run -e API_KEY=ibk_... apps/api/load/k6.js   # needs the mock provider configured
cd apps/web && E2E_API_KEY=ibk_... pnpm e2e    # Playwright against the running demo stack
```

## Tech

The repo is a pnpm workspace with two deployables. The API image also runs the worker (`node dist/worker.js`) and the mock provider.

```
apps/api/   Express 5 API + queue worker: TypeScript (ESM, strict), Postgres 17 via pg, zod, pino, prom-client, Sentry, Anthropic SDK
  src/modules/providers/   catalog (configured providers), pricing, SSE parsing, streaming client
  src/modules/runs/        routes, repository (queue claim, report SQL), worker job processing, retry backoff
  src/modules/judge/       Claude judge with structured output; a no-op judge when no key is set
  src/modules/prompts/     prompt sets
  src/modules/schedules/   scheduled re-runs
  src/modules/auth/        hashed API keys
  src/modules/health/      /healthz, /readyz, /metrics
  src/lib/                 Express setup, pool, migrations, lifecycle, metrics, error tracking, idempotency
  src/app.ts, server.ts, worker.ts   composition roots; config.ts is the only reader of process.env
  src/dev/mock-provider.ts           OpenAI-compatible mock for demos, tests and load tests
ops/prometheus/  scrape config (API + worker), p95/p99 recording rules, alerts
scripts/         smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
apps/web/   Next.js 16 (App Router, React 19, Tailwind 4): server-rendered public results pages
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`. ESLint runs with typescript-eslint's type-checked rules. Every SQL query has a typed row shape. zod validates env, request bodies, streamed provider events, the judge's verdict, and every API response the web app reads.

**Queue and reliability:**

- **Claiming:** workers claim jobs with `FOR UPDATE SKIP LOCKED` and hold a lease (provider timeout + 3 × judge timeout + 30 s). A crashed worker's jobs are reclaimed when the lease expires.
- **Bounded retries:** 429, 5xx, timeouts and network errors are retried with full-jitter exponential backoff (2 s doubling, capped at 60 s), up to `JOB_MAX_ATTEMPTS` (3). Other 4xx errors fail at once. Redirects are refused.
- **Closing a run:** the worker locks the run row before checking for open jobs, so two workers finishing the last jobs can't both miss the close.
- **Idempotent creates:** `POST /v1/runs` accepts an `Idempotency-Key`. A retry replays the stored response, a different body with the same key returns 422, and a concurrent duplicate returns 409. Jobs are unique per run, prompt, provider and model.
- **Timeouts:** provider calls 60 s, judge calls 60 s with 2 SDK retries, DB statements 10 s.
- **Pagination:** every list takes `limit` (max 100) and `offset`.
- **Database pool:** the API keeps up to 10 connections and each worker up to `WORKER_CONCURRENCY + 2` (6 by default). Keep (API replicas × 10 + workers × 6) below Postgres `max_connections`.
- **Indexes:** the claim uses two partial indexes (queued jobs by `run_after`, running jobs by `locked_until`), and the report is an index-only scan on `(run_id, provider, model)`. Both were checked with `EXPLAIN` after the load test.

**Operations:**

- **API shutdown:** SIGTERM first fails readiness and drains in-flight requests, then closes keep-alive sockets and the pool, under a hard deadline.
- **Worker shutdown:** the worker stops claiming, waits for in-flight calls to finish, then closes its health server and pool. Unfinished jobs go back to the queue when their lease expires.
- **Crashes and timeouts:** unhandled errors take the same shutdown path and exit 1. HTTP servers have request, header and keep-alive timeouts.
- **Image and code scanning:** CI scans every image with Trivy and fails on fixable HIGH or CRITICAL CVEs. CodeQL runs on pushes, pull requests and weekly. Runtime images drop npm and corepack, and the Node base image is pinned by digest.
- **Updates:** Dependabot covers npm packages, Actions and base images.

**Monitoring and error tracking:**

- **Metrics:** per-route latency; `benchmark_calls_total{provider,status}` and per-provider call latency; judge calls by status; queue backlog; the worker's last loop time; schedules started; and Postgres up/latency.
- **Prometheus:** `ops/prometheus` records p95 and p99 per route and p95 per provider. It alerts on the API or worker being down, readiness failing, 5xx rate above 2%, p99 above 1 s, a stalled worker, a queue backlog over 5,000 calls, a provider failing over 20% of calls, and the judge failing. Start it with `docker compose --profile monitoring up` (port 9090). Rules are validated with `promtool` in CI.
- **Error tracking:** set `SENTRY_DSN` to report 5xx errors and crashes from the API and worker to Sentry.
- **What to watch in production:** `WorkerStalled`, `QueueBacklog`, `ProviderFailing` (a provider outage skews the published numbers), and `JudgeFailing`.

**Backups, staging and rollback:**

- **Backups:** `scripts/backup.sh` and `scripts/restore.sh` wrap `pg_dump` and `pg_restore`. `scripts/backup-restore-test.sh` restores into a scratch database and compares row counts per table. CI runs it.
- **Staging smoke test:** `scripts/smoke.sh <base-url> [api-key] [provider/model]` checks health and readiness, creates a prompt set, starts a run, retries it idempotently and waits for it to finish. CI runs it against the Compose stack with the mock provider.
- **Rollback:** CI tags images with the git SHA, so you can redeploy the previous SHA to roll back. Migrations are additive only (expand, then contract), so the previous image keeps working.

**Security:**

- **Keys and secrets:** API keys are stored as SHA-256 hashes and shown once. Provider and Anthropic keys come only from env and are never logged.
- **Ownership:** runs, results, prompt sets and schedules are scoped to the key that created them. Another key gets 404.
- **Request limits:** per-IP rate limit, plus a stricter per-key limit on starting runs (10 per minute), a 512 KB body limit, and caps of 200 prompts per set and 2,000 calls per run, since every call costs money.
- **Untrusted text:** prompts and model outputs reach the judge inside tags, with tag-like text escaped, and the judge is told never to follow instructions inside them. Its verdict is schema-validated. Outputs are stored truncated to 4,000 characters.
- **Public data:** the public endpoints return only aggregates, and only for runs marked public.
- **Headers, CORS and logs:** helmet on the API, with CORS limited to `CORS_ORIGINS` (none by default). The web app sets CSP `frame-ancestors` and X-Frame-Options. Authorization, cookie and idempotency headers are redacted from logs. One error handler returns safe 4xx messages and hides 5xx details.
- **Runtime:** config is validated at boot, and containers run non-root on a read-only filesystem with all capabilities dropped.
- **CI:** runs `pnpm audit`, a circular-dependency check, lint, typecheck, build, tests against Postgres, rule validation, an end-to-end stack check and SHA-tagged Docker builds. The end-to-end check covers the smoke test, Playwright, backup and restore, and a graceful stop of every service that must exit 0.

**Measured** on an M-series laptop with the API, worker (concurrency 8) and mock provider on the host and Postgres 17 in Docker, with rate limits raised for the single load-test IP. The load was 50 readers of the public list and report with 0.5 s think time, plus 5 new runs per second (5 calls each) for 40 s. That gave 0 errors in 7,637 requests, with a 95th-percentile latency of 14 ms for reads and 12 ms for starting runs. The worker drained all 1,010 queued calls.

## Tradeoffs

- **Tested against the mock provider only.** No live Together, Fireworks, Groq, OpenAI or Claude call was made while building this, because no keys were set. The adapters follow each provider's documented OpenAI-compatible streaming format, including Groq's `x_groq.usage`.
- **Prices in `pricing.json` are illustrative.** Check them against each provider's price page before publishing numbers. Unpriced models report no cost.
- **Latency includes the network path** from wherever the worker runs. Published numbers should say where they were measured from.
- **Single-turn text prompts only.** No system prompts, multi-turn chats, tools or images, and sampling uses each provider's default temperature.
- **Calls within a run go out as fast as workers allow,** so a big run can hit a provider's rate limit. Retries absorb short bursts, but there is no per-provider concurrency cap yet.
- **The judge is one Claude call per answer.** That is accurate but adds cost. Batching or a cheaper judge model is the next step for large runs.
- **No Redis/BullMQ.** The Postgres queue with leases handles claiming, retries and replica safety without another service.
- **The web app is read-only.** Creating prompt sets, runs and schedules is API-only.
- **In-memory rate limits** apply per instance.
- **Missed schedule slots aren't replayed.** A schedule that was due while workers were down runs once, then moves to its next slot.
