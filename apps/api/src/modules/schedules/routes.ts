import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { IdParams, NewRun, PageQuery } from "../runs/schemas.js";
import type { ScheduleRepository } from "./repository.js";

const NewSchedule = NewRun.extend({
  intervalMinutes: z
    .number()
    .int()
    .min(15)
    .max(60 * 24 * 30),
});

/** Scheduled re-runs of a prompt set, scoped to the caller's API key. */
export function scheduleRoutes(deps: { repo: ScheduleRepository; providers: ReadonlySet<string>; authenticate: RequestHandler }): Router {
  const router = Router();
  router.post("/v1/schedules", deps.authenticate, async (req, res) => {
    const s = NewSchedule.parse(req.body);
    const bad = s.targets.find((t) => !deps.providers.has(t.provider));
    if (bad) return void res.status(400).json({ error: `Provider "${bad.provider}" is not configured` });
    const created = await deps.repo.create(res.locals.apiKeyId!, s);
    if (!created) return void res.status(404).json({ error: "Prompt set not found" });
    res.status(201).json(created);
  });
  router.get("/v1/schedules", deps.authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, schedules: await deps.repo.list(res.locals.apiKeyId!, page) });
  });
  router.delete("/v1/schedules/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const deleted = params.success && (await deps.repo.delete(res.locals.apiKeyId!, params.data.id));
    if (!deleted) return void res.status(404).json({ error: "Not found" });
    res.status(204).end();
  });
  return router;
}
