import { z } from "zod";

const ApiUrl = z.string().url().default("http://localhost:3000");

export const RunId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const Target = z.object({ provider: z.string(), model: z.string() });

export const TargetReport = z.object({
  provider: z.string(),
  model: z.string(),
  calls: z.number(),
  succeeded: z.number(),
  failed: z.number(),
  pending: z.number(),
  errorRate: z.number().nullable(),
  latencyP50Ms: z.number().nullable(),
  latencyP95Ms: z.number().nullable(),
  ttftP50Ms: z.number().nullable(),
  ttftP95Ms: z.number().nullable(),
  outputTokensPerSecond: z.number().nullable(),
  totalCostUsd: z.number().nullable(),
  costPer1kCallsUsd: z.number().nullable(),
  qualityMean: z.number().nullable(),
  judged: z.number(),
});

const Run = z.object({
  id: z.number(),
  promptSetName: z.string(),
  status: z.enum(["queued", "done"]),
  judge: z.boolean(),
  scheduleId: z.number().nullable(),
  targets: z.array(Target),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});

export const PublicRunsSchema = z.object({ runs: z.array(Run) });
export const PublicRunSchema = Run.extend({ report: z.array(TargetReport) });

export type TargetReport = z.infer<typeof TargetReport>;
export type PublicRun = z.infer<typeof PublicRunSchema>;

export const apiBase = () => ApiUrl.parse(process.env.API_URL);

/** Server-side GET validated against the contract above, so API drift fails here, not as a broken page. Null on 404. */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, fetchImpl: typeof fetch = fetch): Promise<T | null> {
  const res = await fetchImpl(new URL(path, apiBase()), { cache: "no-store", signal: AbortSignal.timeout(5_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`API ${res.status} for ${path}`);
  return schema.parse(await res.json());
}
