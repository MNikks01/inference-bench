import type { TargetReport } from "./api";

export const ms = (n: number | null) => (n === null ? "—" : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);
export const usd = (n: number | null) => (n === null ? "—" : `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`);
export const pct = (n: number | null) => (n === null ? "—" : `${(n * 100).toFixed(n > 0 && n < 0.01 ? 2 : 0)}%`);
export const num = (n: number | null, digits = 1) => (n === null ? "—" : n.toFixed(digits));

export type Metric =
  "latencyP50Ms" | "latencyP95Ms" | "ttftP50Ms" | "outputTokensPerSecond" | "costPer1kCallsUsd" | "qualityMean" | "errorRate";
const HIGHER_IS_BETTER: ReadonlySet<Metric> = new Set(["outputTokensPerSecond", "qualityMean"]);

/** The target key that wins each metric, so the table can highlight it. Ties go to the first; metrics with under two values have no winner. */
export function winners(rows: TargetReport[]): Partial<Record<Metric, string>> {
  const out: Partial<Record<Metric, string>> = {};
  const metrics: Metric[] = [
    "latencyP50Ms",
    "latencyP95Ms",
    "ttftP50Ms",
    "outputTokensPerSecond",
    "costPer1kCallsUsd",
    "qualityMean",
    "errorRate",
  ];
  for (const m of metrics) {
    const scored = rows.filter((r) => r[m] !== null);
    if (scored.length < 2) continue;
    const better = (a: number, b: number) => (HIGHER_IS_BETTER.has(m) ? a > b : a < b);
    const best = scored.reduce((a, b) => (better(b[m]!, a[m]!) ? b : a));
    out[m] = targetKey(best);
  }
  return out;
}

export const targetKey = (r: { provider: string; model: string }) => `${r.provider}/${r.model}`;

/** Bar widths (percent of the slowest p95) for the latency chart. */
export function latencyBars(rows: TargetReport[]) {
  const max = Math.max(0, ...rows.map((r) => r.latencyP95Ms ?? 0));
  return rows.map((r) => ({
    key: targetKey(r),
    p50: max && r.latencyP50Ms !== null ? (r.latencyP50Ms / max) * 100 : 0,
    p95: max && r.latencyP95Ms !== null ? (r.latencyP95Ms / max) * 100 : 0,
    label: `${ms(r.latencyP50Ms)} / ${ms(r.latencyP95Ms)}`,
  }));
}
