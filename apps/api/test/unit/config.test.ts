import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const c = loadConfig({ DATABASE_URL: "postgres://u:p@localhost:5432/db" });
    expect(c).toMatchObject({ PORT: 3000, RUN_RATE_LIMIT_PER_MINUTE: 10, JUDGE_MODEL: "claude-opus-5-5", JOB_MAX_ATTEMPTS: 3 });
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
  });
  it("treats empty strings as unset", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://x/db", ANTHROPIC_API_KEY: "", MOCK_PROVIDER_URL: "" }).MOCK_PROVIDER_URL).toBeUndefined();
  });
  it("fails fast on bad values", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: "postgres://x/db", WORKER_CONCURRENCY: "0" })).toThrow(/WORKER_CONCURRENCY/);
    expect(() => loadConfig({ DATABASE_URL: "postgres://x/db", MOCK_PROVIDER_URL: "not a url" })).toThrow(/MOCK_PROVIDER_URL/);
  });
});
