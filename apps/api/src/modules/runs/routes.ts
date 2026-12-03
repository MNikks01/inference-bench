import { Router, type RequestHandler } from "express";
import type { PriceTable } from "../providers/pricing.js";
import type { RunRepository } from "./repository.js";
import { IdParams, NewRun, PageQuery, type Target } from "./schemas.js";

export interface RunRouteDeps {
  repo: RunRepository;
  providers: ReadonlySet<string>;
  prices: PriceTable;
  judgeEnabled: boolean;
  maxJobsPerRun: number;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  runLimit: RequestHandler;
}

/** Benchmark runs, scoped to the caller's API key, plus the public results feed. */
export function runRoutes(deps: RunRouteDeps): Router {
  const { repo } = deps;
  const router = Router();
  const unknownTarget = (targets: Target[]) => targets.find((t) => !deps.providers.has(t.provider));

  router.get("/v1/providers", deps.authenticate, (_req, res) => {
    res.json({
      judge: deps.judgeEnabled,
      providers: [...deps.providers].sort().map((name) => ({ name, pricedModels: Object.keys(deps.prices[name] ?? {}) })),
    });
  });

  router.post("/v1/runs", deps.authenticate, deps.runLimit, deps.idempotency, async (req, res) => {
    const run = NewRun.parse(req.body);
    const bad = unknownTarget(run.targets);
    if (bad) return void res.status(400).json({ error: `Provider "${bad.provider}" is not configured` });
    const created = await repo.create(res.locals.apiKeyId!, run, deps.maxJobsPerRun);
    if (!created) return void res.status(404).json({ error: "Prompt set not found" });
    if ("tooLarge" in created)
      return void res.status(400).json({ error: `Run would make ${created.tooLarge} calls; the limit is ${deps.maxJobsPerRun}` });
    res.status(202).json({ id: created.id, jobs: created.jobs, status: "queued" });
  });

  router.get("/v1/runs", deps.authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, runs: await repo.list(res.locals.apiKeyId!, page) });
  });

  router.get("/v1/runs/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const run = params.success ? await repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!run) return void res.status(404).json({ error: "Not found" });
    res.json({ ...run, report: await repo.report(run.id) });
  });

  router.get("/v1/runs/:id/results", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const run = params.success ? await repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!run) return void res.status(404).json({ error: "Not found" });
    const page = PageQuery.parse(req.query);
    res.json({ ...page, results: await repo.results(run.id, page) });
  });

  // Public results: aggregate reports only, never prompts or outputs.
  router.get("/public/runs", async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, runs: await repo.listPublic(page) });
  });

  router.get("/public/runs/:id", async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const run = params.success ? await repo.get(null, params.data.id) : undefined;
    if (!run) return void res.status(404).json({ error: "Not found" });
    res.json({ ...run, report: await repo.report(run.id) });
  });

  return router;
}
