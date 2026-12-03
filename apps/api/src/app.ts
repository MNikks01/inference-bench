import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { healthRoutes } from "./modules/health/routes.js";
import { PromptSetRepository } from "./modules/prompts/repository.js";
import { promptSetRoutes } from "./modules/prompts/routes.js";
import type { PriceTable } from "./modules/providers/pricing.js";
import { RunRepository } from "./modules/runs/repository.js";
import { runRoutes } from "./modules/runs/routes.js";
import { ScheduleRepository } from "./modules/schedules/repository.js";
import { scheduleRoutes } from "./modules/schedules/routes.js";

export interface AppDeps {
  config: Pick<
    Config,
    "LOG_LEVEL" | "RATE_LIMIT_PER_MINUTE" | "RUN_RATE_LIMIT_PER_MINUTE" | "TRUST_PROXY" | "CORS_ORIGINS" | "MAX_JOBS_PER_RUN"
  >;
  pool: pg.Pool;
  /** Names of the providers this deployment can call. */
  providers: ReadonlySet<string>;
  prices: PriceTable;
  judgeEnabled: boolean;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({
  config,
  pool,
  providers,
  prices,
  judgeEnabled,
  metrics = createMetrics(),
  isShuttingDown = () => false,
}: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));
  const idem = idempotency(pool);

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(express.json({ limit: "512kb" }));
  app.use(promptSetRoutes({ repo: new PromptSetRepository(pool), authenticate, idempotency: idem }));
  app.use(
    runRoutes({
      repo: new RunRepository(pool),
      providers,
      prices,
      judgeEnabled,
      maxJobsPerRun: config.MAX_JOBS_PER_RUN,
      authenticate,
      idempotency: idem,
      // Runs spend money at the providers, so they get their own per-key limit on top of the per-IP one.
      runLimit: perMinute(config.RUN_RATE_LIMIT_PER_MINUTE, (_req, res) => `key:${res.locals.apiKeyId}`),
    }),
  );
  app.use(scheduleRoutes({ repo: new ScheduleRepository(pool), providers, authenticate }));
  return finish(app);
}
