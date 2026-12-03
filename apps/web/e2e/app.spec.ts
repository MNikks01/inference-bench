import { expect, test } from "@playwright/test";

const API = process.env.API_URL ?? "http://localhost:3000";
const KEY = process.env.E2E_API_KEY;

// Seeds one public run against the mock provider and waits for the worker to finish it.
test.beforeAll(async ({ request }) => {
  test.skip(!KEY, "E2E_API_KEY not set");
  const auth = { authorization: `Bearer ${KEY}` };
  const set = await request.post(`${API}/v1/prompt-sets`, {
    headers: auth,
    data: { name: "e2e capitals", prompts: [{ input: "Capital of France?", reference: "Paris" }, { input: "Capital of Italy?" }] },
  });
  const run = await request.post(`${API}/v1/runs`, {
    headers: auth,
    data: {
      promptSetId: ((await set.json()) as { id: number }).id,
      targets: [
        { provider: "mock", model: "mock-fast" },
        { provider: "mock", model: "mock-slow" },
      ],
      public: true,
    },
  });
  const id = ((await run.json()) as { id: number }).id;
  await expect
    .poll(async () => ((await (await request.get(`${API}/public/runs/${id}`)).json()) as { status: string }).status, { timeout: 60_000 })
    .toBe("done");
});

test("lists public runs and shows a run's per-target report", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Open-model inference benchmarks" })).toBeVisible();
  await page
    .getByRole("row", { name: /e2e capitals/ })
    .first()
    .getByRole("link")
    .click();
  await expect(page.getByRole("heading", { name: /Run #\d+: e2e capitals/ })).toBeVisible();
  for (const model of ["mock-fast", "mock-slow"]) await expect(page.getByRole("cell", { name: `mock ${model}` })).toBeVisible();
  await expect(page.getByRole("list", { name: "Latency by target" }).getByRole("listitem")).toHaveCount(2);
});

test("unknown runs show not found and pages send security headers", async ({ page, request }) => {
  await page.goto("/runs/999999999");
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  await page.goto("/runs/abc");
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  const res = await request.get("/");
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
});
