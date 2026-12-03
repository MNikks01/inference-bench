import { describe, expect, it } from "vitest";
import type { TargetReport } from "@/lib/api";
import { latencyBars, ms, pct, usd, winners } from "@/lib/report";

const row = (provider: string, over: Partial<TargetReport>): TargetReport => ({
  provider,
  model: "m",
  calls: 10,
  succeeded: 10,
  failed: 0,
  pending: 0,
  errorRate: 0,
  latencyP50Ms: null,
  latencyP95Ms: null,
  ttftP50Ms: null,
  ttftP95Ms: null,
  outputTokensPerSecond: null,
  totalCostUsd: null,
  costPer1kCallsUsd: null,
  qualityMean: null,
  judged: 0,
  ...over,
});

describe("winners", () => {
  it("picks the lowest latency and cost and the highest quality and throughput", () => {
    const rows = [
      row("a", { latencyP50Ms: 300, costPer1kCallsUsd: 0.5, qualityMean: 8, outputTokensPerSecond: 40 }),
      row("b", { latencyP50Ms: 200, costPer1kCallsUsd: 0.9, qualityMean: 6, outputTokensPerSecond: 90 }),
    ];
    expect(winners(rows)).toMatchObject({
      latencyP50Ms: "b/m",
      costPer1kCallsUsd: "a/m",
      qualityMean: "a/m",
      outputTokensPerSecond: "b/m",
    });
  });
  it("names no winner with fewer than two values, and ignores nulls", () => {
    const w = winners([row("a", { latencyP50Ms: 100 }), row("b", { latencyP50Ms: null })]);
    expect(w.latencyP50Ms).toBeUndefined();
  });
});

describe("formatting", () => {
  it("formats latency, money and percentages, with a dash for missing values", () => {
    expect([ms(842), ms(1530), ms(null)]).toEqual(["842 ms", "1.53 s", "—"]);
    expect([usd(0.0042), usd(1.5), usd(null)]).toEqual(["$0.0042", "$1.50", "—"]);
    expect([pct(0), pct(0.25), pct(0.005), pct(null)]).toEqual(["0%", "25%", "0.50%", "—"]);
  });
  it("scales latency bars to the slowest p95", () => {
    const bars = latencyBars([row("a", { latencyP50Ms: 100, latencyP95Ms: 200 }), row("b", { latencyP50Ms: 50, latencyP95Ms: 100 })]);
    expect(bars.map((b) => [b.p50, b.p95])).toEqual([
      [50, 100],
      [25, 50],
    ]);
    expect(latencyBars([row("a", {})])[0]).toMatchObject({ p50: 0, p95: 0 });
  });
});
