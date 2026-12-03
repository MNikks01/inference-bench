import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Process, per-route latency, per-dependency health and benchmark metrics. One registry per process. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const dependencyUp = new Gauge({
    name: "dependency_up",
    help: "1 if the last call to the dependency succeeded",
    labelNames: ["dependency"],
    registers: [registry],
  });
  const dependencyLatency = new Histogram({
    name: "dependency_latency_seconds",
    help: "Latency of calls to a dependency",
    labelNames: ["dependency"],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30],
    registers: [registry],
  });

  /** Times a call to a dependency and records whether it succeeded. */
  async function track<T>(dependency: string, fn: () => Promise<T>): Promise<T> {
    const end = dependencyLatency.startTimer({ dependency });
    try {
      const result = await fn();
      dependencyUp.set({ dependency }, 1);
      return result;
    } catch (err) {
      dependencyUp.set({ dependency }, 0);
      throw err;
    } finally {
      end();
    }
  }

  const calls = new Counter({
    name: "benchmark_calls_total",
    help: "Benchmark calls to providers by outcome (ok, retry, failed)",
    labelNames: ["provider", "status"],
    registers: [registry],
  });
  const callLatency = new Histogram({
    name: "benchmark_call_latency_seconds",
    help: "End-to-end latency of successful benchmark calls",
    labelNames: ["provider"],
    buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
    registers: [registry],
  });
  const judgeCalls = new Counter({
    name: "judge_calls_total",
    help: "Quality-judge calls by outcome (ok, no_verdict, error)",
    labelNames: ["status"],
    registers: [registry],
  });
  const queueBacklog = new Gauge({ name: "job_queue_backlog", help: "Jobs queued or running", registers: [registry] });
  const workerLastLoop = new Gauge({
    name: "worker_last_loop_timestamp_seconds",
    help: "Unix time the worker last completed a poll",
    registers: [registry],
  });
  const schedulesStarted = new Counter({ name: "scheduled_runs_started_total", help: "Runs started by schedules", registers: [registry] });

  return { registry, httpDuration, track, calls, callLatency, judgeCalls, queueBacklog, workerLastLoop, schedulesStarted };
}

export type Metrics = ReturnType<typeof createMetrics>;
