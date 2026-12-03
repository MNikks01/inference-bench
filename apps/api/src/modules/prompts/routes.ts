import { Router, type RequestHandler } from "express";
import { IdParams, PageQuery } from "../runs/schemas.js";
import type { PromptSetRepository } from "./repository.js";
import { NewPromptSet } from "./schemas.js";

/** Prompt sets, scoped to the caller's API key. */
export function promptSetRoutes(deps: { repo: PromptSetRepository; authenticate: RequestHandler; idempotency: RequestHandler }): Router {
  const router = Router();
  router.post("/v1/prompt-sets", deps.authenticate, deps.idempotency, async (req, res) => {
    const set = NewPromptSet.parse(req.body);
    const id = await deps.repo.create(res.locals.apiKeyId!, set);
    res.status(201).json({ id, name: set.name, promptCount: set.prompts.length });
  });
  router.get("/v1/prompt-sets", deps.authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, promptSets: await deps.repo.list(res.locals.apiKeyId!, page) });
  });
  router.get("/v1/prompt-sets/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const set = params.success ? await deps.repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!set) return void res.status(404).json({ error: "Not found" });
    res.json(set);
  });
  return router;
}
