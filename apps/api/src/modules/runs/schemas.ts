import { z } from "zod";

export const Target = z.object({
  provider: z.string().regex(/^[a-z]{1,32}$/),
  model: z.string().regex(/^[\w.:/-]{1,128}$/),
});
export type Target = z.infer<typeof Target>;

export const Targets = z
  .array(Target)
  .min(1)
  .max(8)
  .refine((ts) => new Set(ts.map((t) => `${t.provider}:${t.model}`)).size === ts.length, { message: "targets must be unique" });

export const NewRun = z.object({
  promptSetId: z.coerce.number().int().positive(),
  targets: Targets,
  judge: z.boolean().default(true),
  /** Public runs appear on the results page without a key. */
  public: z.boolean().default(false),
});
export type NewRun = z.infer<typeof NewRun>;

export const IdParams = z.object({ id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type PageQuery = z.infer<typeof PageQuery>;

/** Per-target summary of a run. Numbers are null until a call succeeds (or when no call reported them). */
export const TargetReport = z.object({
  provider: z.string(),
  model: z.string(),
  calls: z.number().int(),
  succeeded: z.number().int(),
  failed: z.number().int(),
  pending: z.number().int(),
  errorRate: z.number().nullable(),
  latencyP50Ms: z.number().nullable(),
  latencyP95Ms: z.number().nullable(),
  ttftP50Ms: z.number().nullable(),
  ttftP95Ms: z.number().nullable(),
  outputTokensPerSecond: z.number().nullable(),
  totalCostUsd: z.number().nullable(),
  costPer1kCallsUsd: z.number().nullable(),
  qualityMean: z.number().nullable(),
  judged: z.number().int(),
});
export type TargetReport = z.infer<typeof TargetReport>;

export const RunSummary = z.object({
  id: z.number().int(),
  promptSetId: z.number().int(),
  promptSetName: z.string(),
  status: z.enum(["queued", "done"]),
  judge: z.boolean(),
  public: z.boolean(),
  scheduleId: z.number().int().nullable(),
  targets: z.array(Target),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type RunSummary = z.infer<typeof RunSummary>;
