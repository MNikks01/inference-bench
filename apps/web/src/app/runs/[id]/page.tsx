import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { apiGet, PublicRunSchema, RunId, type TargetReport } from "@/lib/api";
import { latencyBars, type Metric, ms, num, pct, targetKey, usd, winners } from "@/lib/report";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const id = RunId.safeParse((await params).id);
  return { title: id.success ? `Run #${id.data}` : "Run not found" };
}

const columns: { key: Metric; label: string; format: (r: TargetReport) => string }[] = [
  { key: "latencyP50Ms", label: "p50 latency", format: (r) => ms(r.latencyP50Ms) },
  { key: "latencyP95Ms", label: "p95 latency", format: (r) => ms(r.latencyP95Ms) },
  { key: "ttftP50Ms", label: "p50 first token", format: (r) => ms(r.ttftP50Ms) },
  { key: "outputTokensPerSecond", label: "Output tok/s", format: (r) => num(r.outputTokensPerSecond) },
  { key: "costPer1kCallsUsd", label: "Cost / 1k calls", format: (r) => usd(r.costPer1kCallsUsd) },
  { key: "qualityMean", label: "Quality (1–10)", format: (r) => (r.judged ? `${num(r.qualityMean)} (${r.judged})` : "—") },
  { key: "errorRate", label: "Errors", format: (r) => pct(r.errorRate) },
];

export default async function RunPage({ params }: Props) {
  const id = RunId.safeParse((await params).id);
  if (!id.success) notFound();
  const run = await apiGet(`/public/runs/${id.data}`, PublicRunSchema);
  if (!run) notFound();
  const best = winners(run.report);
  const bars = latencyBars(run.report);
  const pending = run.report.reduce((n, r) => n + r.pending, 0);

  return (
    <div className="space-y-10">
      <div className="space-y-1">
        <Link href="/" className="text-sm text-zinc-500 hover:underline">
          ← All runs
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">
          Run #{run.id}: {run.promptSetName}
        </h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          {run.status === "done" ? `Finished ${run.finishedAt?.slice(0, 16).replace("T", " ")} UTC` : `Running: ${pending} calls left`}
          {run.judge ? "" : " · not judged"}
        </p>
      </div>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Results by provider and model</h2>
        <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
          <table className="w-full text-left text-sm">
            <thead className="bg-zinc-50 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
              <tr>
                <th className="px-4 py-3 font-medium">Target</th>
                {columns.map((c) => (
                  <th key={c.key} className="px-4 py-3 text-right font-medium">
                    {c.label}
                  </th>
                ))}
                <th className="px-4 py-3 text-right font-medium">Calls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {run.report.map((r) => {
                const key = targetKey(r);
                return (
                  <tr key={key}>
                    <td className="px-4 py-3">
                      <span className="font-medium">{r.provider}</span> <span className="text-zinc-500">{r.model}</span>
                    </td>
                    {columns.map((c) => (
                      <td
                        key={c.key}
                        className={`px-4 py-3 text-right tabular-nums ${best[c.key] === key ? "font-semibold text-emerald-700 dark:text-emerald-400" : ""}`}
                      >
                        {c.format(r)}
                      </td>
                    ))}
                    <td className="px-4 py-3 text-right tabular-nums">
                      {r.succeeded}/{r.calls}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-zinc-500">Best value per column in green. Costs use list prices per million tokens.</p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Latency, p50 and p95</h2>
        <div className="space-y-3" role="list" aria-label="Latency by target">
          {bars.map((b) => (
            <div key={b.key} role="listitem" className="grid grid-cols-[minmax(8rem,16rem)_1fr_8rem] items-center gap-3 text-sm">
              <span className="truncate">{b.key}</span>
              <div className="relative h-4 rounded bg-zinc-100 dark:bg-zinc-800">
                <div className="absolute inset-y-0 left-0 rounded bg-sky-300 dark:bg-sky-800" style={{ width: `${b.p95}%` }} />
                <div className="absolute inset-y-0 left-0 rounded bg-sky-600 dark:bg-sky-400" style={{ width: `${b.p50}%` }} />
              </div>
              <span className="text-right tabular-nums text-zinc-600 dark:text-zinc-400">{b.label}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
