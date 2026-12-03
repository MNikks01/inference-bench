import type { Metrics } from "../../lib/metrics.js";
import type { Judge, Verdict } from "../judge/judge.js";
import type { Provider } from "../providers/catalog.js";
import { complete, ProviderError, type Completion } from "../providers/client.js";
import { costUsd, type PriceTable } from "../providers/pricing.js";
import type { ClaimedJob, RunRepository } from "./repository.js";
import { backoffMs } from "./retry.js";

export interface WorkerDeps {
  repo: RunRepository;
  providers: ReadonlyMap<string, Provider>;
  prices: PriceTable;
  judge: Judge;
  metrics: Metrics;
  log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
  maxAttempts: number;
  timeoutMs: number;
  maxOutputTokens: number;
  fetchFn?: typeof fetch;
  random?: () => number;
}

/**
 * Runs one benchmark call. Retryable provider failures go back on the queue with backoff until maxAttempts;
 * anything else fails the job. Judging is best effort: a judge outage leaves quality empty, not the call failed.
 */
export async function processJob(job: ClaimedJob, d: WorkerDeps): Promise<void> {
  const provider = d.providers.get(job.provider);
  if (job.attempts > d.maxAttempts) return d.repo.fail(job, `gave up after ${d.maxAttempts} attempts`);
  if (!provider) return d.repo.fail(job, `provider "${job.provider}" is not configured`);

  let completion: Completion;
  try {
    completion = await d.metrics.track(`provider_${job.provider}`, () =>
      complete(provider, job.model, job.input, { timeoutMs: d.timeoutMs, maxTokens: d.maxOutputTokens, fetchFn: d.fetchFn }),
    );
  } catch (err) {
    const message = err instanceof ProviderError ? err.message : "unexpected error";
    if (!(err instanceof ProviderError)) d.log.error({ err, jobId: job.id }, "benchmark call crashed");
    const retry = err instanceof ProviderError && err.retryable && job.attempts < d.maxAttempts;
    d.metrics.calls.inc({ provider: job.provider, status: retry ? "retry" : "failed" });
    return retry ? d.repo.retry(job.id, backoffMs(job.attempts, d.random), message) : d.repo.fail(job, message);
  }
  d.metrics.calls.inc({ provider: job.provider, status: "ok" });
  d.metrics.callLatency.observe({ provider: job.provider }, completion.latencyMs / 1000);

  let verdict: Verdict | null = null;
  let judgeReason: string | null = null;
  if (job.judge && d.judge.enabled) {
    try {
      verdict = await d.metrics.track("anthropic", () =>
        d.judge.score({ input: job.input, reference: job.reference, output: completion.output }),
      );
      d.metrics.judgeCalls.inc({ status: verdict ? "ok" : "no_verdict" });
    } catch (err) {
      d.log.warn({ err, jobId: job.id }, "judge failed; storing the call without a quality score");
      d.metrics.judgeCalls.inc({ status: "error" });
      judgeReason = "judge unavailable";
    }
  }

  await d.repo.succeed(job, {
    ...completion,
    costUsd: costUsd(d.prices, job.provider, job.model, { input: completion.inputTokens, output: completion.outputTokens }),
    judgeScore: verdict?.score ?? null,
    judgeReason: verdict?.reason ?? judgeReason,
  });
}
