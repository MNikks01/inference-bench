import Link from "next/link";
import { apiGet, PublicRunsSchema } from "@/lib/api";

export const dynamic = "force-dynamic";

export default async function RunsPage() {
  const data = await apiGet("/public/runs?limit=50", PublicRunsSchema);
  const runs = data?.runs ?? [];
  return (
    <div className="space-y-8">
      <section className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Open-model inference benchmarks</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          The same prompts sent to each provider and model, measured for latency, time to first token, throughput and cost per call, with
          answers graded by an LLM judge.
        </p>
      </section>
      <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
        <table className="w-full text-left text-sm">
          <thead className="bg-zinc-50 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
            <tr>
              <th className="px-4 py-3 font-medium">Run</th>
              <th className="px-4 py-3 font-medium">Prompt set</th>
              <th className="px-4 py-3 font-medium">Targets</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 text-right font-medium">Started (UTC)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {runs.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-zinc-500">
                  No public runs yet. Start one with <code>POST /v1/runs</code> and <code>&quot;public&quot;: true</code>.
                </td>
              </tr>
            )}
            {runs.map((r) => (
              <tr key={r.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900">
                <td className="px-4 py-3">
                  <Link href={`/runs/${r.id}`} className="font-medium underline-offset-4 hover:underline">
                    #{r.id}
                  </Link>
                  {r.scheduleId !== null && <span className="ml-2 text-xs text-zinc-500">scheduled</span>}
                </td>
                <td className="px-4 py-3">{r.promptSetName}</td>
                <td className="px-4 py-3 text-zinc-600 dark:text-zinc-400">
                  {r.targets.map((t) => `${t.provider}/${t.model}`).join(", ")}
                </td>
                <td className="px-4 py-3">{r.status === "done" ? "Done" : "Running"}</td>
                <td className="px-4 py-3 text-right tabular-nums">{r.createdAt.slice(0, 16).replace("T", " ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
