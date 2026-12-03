CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- A reusable set of prompts, owned by one API key. Prompts are immutable once created so runs stay comparable.
CREATE TABLE prompt_sets (
  id          bigserial PRIMARY KEY,
  api_key_id  bigint NOT NULL REFERENCES api_keys(id),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX prompt_sets_owner_idx ON prompt_sets (api_key_id, id);

CREATE TABLE prompts (
  id             bigserial PRIMARY KEY,
  prompt_set_id  bigint NOT NULL REFERENCES prompt_sets(id) ON DELETE CASCADE,
  position       int NOT NULL,
  input          text NOT NULL,
  reference      text,
  UNIQUE (prompt_set_id, position)
);

-- Re-runs a prompt set against the same targets every interval_minutes.
CREATE TABLE schedules (
  id                bigserial PRIMARY KEY,
  api_key_id        bigint NOT NULL REFERENCES api_keys(id),
  prompt_set_id     bigint NOT NULL REFERENCES prompt_sets(id),
  targets           jsonb NOT NULL,
  judge             boolean NOT NULL,
  public            boolean NOT NULL,
  interval_minutes  int NOT NULL CHECK (interval_minutes >= 15),
  next_run_at       timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX schedules_owner_idx ON schedules (api_key_id, id);
CREATE INDEX schedules_due_idx ON schedules (next_run_at);

-- One benchmark run: every prompt in the set against every target (provider + model).
CREATE TABLE runs (
  id             bigserial PRIMARY KEY,
  api_key_id     bigint NOT NULL REFERENCES api_keys(id),
  prompt_set_id  bigint NOT NULL REFERENCES prompt_sets(id),
  schedule_id    bigint REFERENCES schedules(id) ON DELETE SET NULL,
  targets        jsonb NOT NULL,
  judge          boolean NOT NULL,
  public         boolean NOT NULL,
  status         text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz
);
CREATE INDEX runs_owner_idx ON runs (api_key_id, id DESC);
CREATE INDEX runs_public_idx ON runs (id DESC) WHERE public;

-- The Postgres job queue: one row per (prompt, target). Workers claim rows with FOR UPDATE SKIP LOCKED.
CREATE TABLE jobs (
  id             bigserial PRIMARY KEY,
  run_id         bigint NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  prompt_id      bigint NOT NULL REFERENCES prompts(id),
  provider       text NOT NULL,
  model          text NOT NULL,
  status         text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts       int NOT NULL DEFAULT 0,
  run_after      timestamptz NOT NULL DEFAULT now(),
  locked_until   timestamptz,
  latency_ms     int,
  ttft_ms        int,
  input_tokens   int,
  output_tokens  int,
  cost_usd       numeric(14, 8),
  output         text,
  error          text,
  judge_score    smallint CHECK (judge_score BETWEEN 1 AND 10),
  judge_reason   text,
  finished_at    timestamptz,
  UNIQUE (run_id, prompt_id, provider, model)
);
CREATE INDEX jobs_ready_idx ON jobs (run_after, id) WHERE status = 'queued';
CREATE INDEX jobs_stale_idx ON jobs (locked_until) WHERE status = 'running';
CREATE INDEX jobs_run_idx ON jobs (run_id, provider, model);
