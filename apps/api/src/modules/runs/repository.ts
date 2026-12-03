import type pg from "pg";
import type { NewRun, PageQuery, RunSummary, Target, TargetReport } from "./schemas.js";

interface RunRow {
  id: string;
  prompt_set_id: string;
  prompt_set_name: string;
  status: "queued" | "done";
  judge: boolean;
  public: boolean;
  schedule_id: string | null;
  targets: Target[];
  created_at: Date;
  finished_at: Date | null;
}

interface ReportRow {
  provider: string;
  model: string;
  calls: number;
  succeeded: number;
  failed: number;
  pending: number;
  latency_p50: number | null;
  latency_p95: number | null;
  ttft_p50: number | null;
  ttft_p95: number | null;
  tokens_per_second: number | null;
  total_cost: number | null;
  avg_cost: number | null;
  quality: number | null;
  judged: number;
}

interface ResultRow {
  id: string;
  position: number;
  input: string;
  provider: string;
  model: string;
  status: string;
  attempts: number;
  latency_ms: number | null;
  ttft_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  output: string | null;
  error: string | null;
  judge_score: number | null;
  judge_reason: string | null;
}

export interface ClaimedJob {
  id: number;
  runId: number;
  provider: string;
  model: string;
  attempts: number;
  input: string;
  reference: string | null;
  judge: boolean;
}

interface ClaimRow {
  id: string;
  run_id: string;
  provider: string;
  model: string;
  attempts: number;
  input: string;
  reference: string | null;
  judge: boolean;
}

export interface JobResult {
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  output: string;
  judgeScore: number | null;
  judgeReason: string | null;
}

const RUN_COLUMNS = `r.id, r.prompt_set_id, s.name AS prompt_set_name, r.status, r.judge, r.public, r.schedule_id, r.targets,
  r.created_at, r.finished_at`;

const toRun = (r: RunRow): RunSummary => ({
  id: Number(r.id),
  promptSetId: Number(r.prompt_set_id),
  promptSetName: r.prompt_set_name,
  status: r.status,
  judge: r.judge,
  public: r.public,
  scheduleId: r.schedule_id === null ? null : Number(r.schedule_id),
  targets: r.targets,
  createdAt: r.created_at.toISOString(),
  finishedAt: r.finished_at?.toISOString() ?? null,
});

const round = (n: number | null, digits: number) => (n === null ? null : Number(n.toFixed(digits)));

const toReport = (r: ReportRow): TargetReport => ({
  provider: r.provider,
  model: r.model,
  calls: r.calls,
  succeeded: r.succeeded,
  failed: r.failed,
  pending: r.pending,
  errorRate: r.succeeded + r.failed === 0 ? null : round(r.failed / (r.succeeded + r.failed), 4),
  latencyP50Ms: round(r.latency_p50, 0),
  latencyP95Ms: round(r.latency_p95, 0),
  ttftP50Ms: round(r.ttft_p50, 0),
  ttftP95Ms: round(r.ttft_p95, 0),
  outputTokensPerSecond: round(r.tokens_per_second, 1),
  totalCostUsd: round(r.total_cost, 6),
  costPer1kCallsUsd: r.avg_cost === null ? null : round(r.avg_cost * 1000, 4),
  qualityMean: round(r.quality, 2),
  judged: r.judged,
});

/** Inserts a run and one queued job per (prompt, target); the caller owns the transaction. Undefined if the set is not the owner's. */
export async function insertRun(client: pg.PoolClient, owner: number, run: NewRun, scheduleId: number | null, maxJobs: number) {
  const count = await client.query<{ n: number }>(
    `SELECT count(p.id)::int AS n FROM prompt_sets s LEFT JOIN prompts p ON p.prompt_set_id = s.id
     WHERE s.id = $1 AND s.api_key_id = $2 GROUP BY s.id`,
    [run.promptSetId, owner],
  );
  if (!count.rows[0]) return undefined;
  const jobs = count.rows[0].n * run.targets.length;
  if (jobs > maxJobs) return { tooLarge: jobs } as const;
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO runs (api_key_id, prompt_set_id, schedule_id, targets, judge, public) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [owner, run.promptSetId, scheduleId, JSON.stringify(run.targets), run.judge, run.public],
  );
  const id = Number(rows[0]!.id);
  await client.query(
    `INSERT INTO jobs (run_id, prompt_id, provider, model)
     SELECT $1, p.id, t.provider, t.model
     FROM prompts p CROSS JOIN jsonb_to_recordset($3::jsonb) AS t(provider text, model text)
     WHERE p.prompt_set_id = $2 ORDER BY p.position`,
    [id, run.promptSetId, JSON.stringify(run.targets)],
  );
  return { id, jobs } as const;
}

export class RunRepository {
  constructor(private readonly pool: pg.Pool) {}

  async create(owner: number, run: NewRun, maxJobs: number) {
    return this.transaction((client) => insertRun(client, owner, run, null, maxJobs));
  }

  async list(owner: number, page: PageQuery) {
    const { rows } = await this.pool.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM runs r JOIN prompt_sets s ON s.id = r.prompt_set_id
       WHERE r.api_key_id = $1 ORDER BY r.id DESC LIMIT $2 OFFSET $3`,
      [owner, page.limit, page.offset],
    );
    return rows.map(toRun);
  }

  async listPublic(page: PageQuery) {
    const { rows } = await this.pool.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM runs r JOIN prompt_sets s ON s.id = r.prompt_set_id
       WHERE r.public ORDER BY r.id DESC LIMIT $1 OFFSET $2`,
      [page.limit, page.offset],
    );
    return rows.map(toRun);
  }

  /** The run if the owner may see it; pass owner null for public access. */
  async get(owner: number | null, id: number) {
    const { rows } = await this.pool.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM runs r JOIN prompt_sets s ON s.id = r.prompt_set_id
       WHERE r.id = $1 AND (r.api_key_id = $2 OR ($2 IS NULL AND r.public))`,
      [id, owner],
    );
    return rows[0] ? toRun(rows[0]) : undefined;
  }

  /** Per-target latency percentiles, cost, quality and error rate, computed in SQL over the run's jobs. */
  async report(runId: number): Promise<TargetReport[]> {
    const { rows } = await this.pool.query<ReportRow>(
      `SELECT provider, model,
         count(*)::int AS calls,
         count(*) FILTER (WHERE status = 'done')::int AS succeeded,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS pending,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'done') AS latency_p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'done') AS latency_p95,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) FILTER (WHERE status = 'done') AS ttft_p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft_ms) FILTER (WHERE status = 'done') AS ttft_p95,
         (sum(output_tokens) FILTER (WHERE status = 'done') * 1000.0
           / nullif(sum(latency_ms - coalesce(ttft_ms, 0)) FILTER (WHERE status = 'done' AND output_tokens IS NOT NULL), 0))::float8
           AS tokens_per_second,
         (sum(cost_usd) FILTER (WHERE status = 'done'))::float8 AS total_cost,
         (avg(cost_usd) FILTER (WHERE status = 'done'))::float8 AS avg_cost,
         (avg(judge_score))::float8 AS quality,
         count(judge_score)::int AS judged
       FROM jobs WHERE run_id = $1 GROUP BY provider, model ORDER BY provider, model`,
      [runId],
    );
    return rows.map(toReport);
  }

  async results(runId: number, page: PageQuery) {
    const { rows } = await this.pool.query<ResultRow>(
      `SELECT j.id, p.position, p.input, j.provider, j.model, j.status, j.attempts, j.latency_ms, j.ttft_ms, j.input_tokens,
         j.output_tokens, j.cost_usd::text, j.output, j.error, j.judge_score, j.judge_reason
       FROM jobs j JOIN prompts p ON p.id = j.prompt_id
       WHERE j.run_id = $1 ORDER BY p.position, j.provider, j.model LIMIT $2 OFFSET $3`,
      [runId, page.limit, page.offset],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      position: r.position,
      input: r.input,
      provider: r.provider,
      model: r.model,
      status: r.status,
      attempts: r.attempts,
      latencyMs: r.latency_ms,
      ttftMs: r.ttft_ms,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
      output: r.output,
      error: r.error,
      judgeScore: r.judge_score,
      judgeReason: r.judge_reason,
    }));
  }

  /**
   * Leases up to `limit` jobs that are due, plus any whose lease expired (a worker died mid-call).
   * SKIP LOCKED lets several workers claim concurrently without blocking or double-claiming.
   */
  async claim(limit: number, leaseMs: number): Promise<ClaimedJob[]> {
    const { rows } = await this.pool.query<ClaimRow>(
      `WITH due AS (
         SELECT id FROM jobs
         WHERE (status = 'queued' AND run_after <= now()) OR (status = 'running' AND locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs j SET status = 'running', attempts = j.attempts + 1, locked_until = now() + make_interval(secs => $2::float8 / 1000)
       FROM due, prompts p, runs r
       WHERE j.id = due.id AND p.id = j.prompt_id AND r.id = j.run_id
       RETURNING j.id, j.run_id, j.provider, j.model, j.attempts, p.input, p.reference, r.judge`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      runId: Number(r.run_id),
      provider: r.provider,
      model: r.model,
      attempts: r.attempts,
      input: r.input,
      reference: r.reference,
      judge: r.judge,
    }));
  }

  async retry(jobId: number, delayMs: number, error: string) {
    await this.pool.query(
      `UPDATE jobs SET status = 'queued', locked_until = NULL, error = $3, run_after = now() + make_interval(secs => $2::float8 / 1000)
       WHERE id = $1 AND status = 'running'`,
      [jobId, delayMs, error],
    );
  }

  async succeed(job: ClaimedJob, r: JobResult) {
    await this.finish(job, (client) =>
      client.query(
        `UPDATE jobs SET status = 'done', locked_until = NULL, error = NULL, finished_at = now(), latency_ms = $2, ttft_ms = $3,
           input_tokens = $4, output_tokens = $5, cost_usd = $6, output = $7, judge_score = $8, judge_reason = $9
         WHERE id = $1 AND status = 'running'`,
        [job.id, r.latencyMs, r.ttftMs, r.inputTokens, r.outputTokens, r.costUsd, r.output, r.judgeScore, r.judgeReason],
      ),
    );
  }

  async fail(job: ClaimedJob, error: string) {
    await this.finish(job, (client) =>
      client.query(
        "UPDATE jobs SET status = 'failed', locked_until = NULL, error = $2, finished_at = now() WHERE id = $1 AND status = 'running'",
        [job.id, error],
      ),
    );
  }

  /** Jobs waiting to run, for the queue-backlog metric and alert. */
  async backlog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued', 'running')");
    return rows[0]!.n;
  }

  /**
   * Records a job's final state and closes the run when it was the last one. The run row is locked first so two
   * workers finishing the last two jobs at once cannot both miss the other's update.
   */
  private async finish(job: ClaimedJob, update: (client: pg.PoolClient) => Promise<unknown>) {
    await this.transaction(async (client) => {
      await client.query("SELECT 1 FROM runs WHERE id = $1 FOR UPDATE", [job.runId]);
      await update(client);
      await client.query(
        `UPDATE runs SET status = 'done', finished_at = now()
         WHERE id = $1 AND status = 'queued' AND NOT EXISTS (SELECT 1 FROM jobs WHERE run_id = $1 AND status IN ('queued', 'running'))`,
        [job.runId],
      );
    });
  }

  private async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
