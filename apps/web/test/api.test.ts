import { afterEach, describe, expect, it } from "vitest";
import { apiGet, PublicRunsSchema, RunId } from "@/lib/api";

const reply = (status: number, body: unknown) =>
  (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;

describe("apiGet", () => {
  afterEach(() => {
    delete process.env.API_URL;
  });

  it("validates the response against the contract", async () => {
    expect(await apiGet("/public/runs", PublicRunsSchema, reply(200, { runs: [] }))).toEqual({ runs: [] });
    await expect(apiGet("/public/runs", PublicRunsSchema, reply(200, { runs: [{ id: "x" }] }))).rejects.toThrow();
  });

  it("maps 404 to null and other failures to errors", async () => {
    expect(await apiGet("/x", PublicRunsSchema, reply(404, {}))).toBeNull();
    await expect(apiGet("/x", PublicRunsSchema, reply(503, {}))).rejects.toThrow(/API 503/);
  });

  it("rejects a malformed API_URL", async () => {
    process.env.API_URL = "not a url";
    await expect(apiGet("/x", PublicRunsSchema, reply(200, {}))).rejects.toThrow();
  });

  it("accepts only positive integer run ids", () => {
    expect(RunId.safeParse("12").success).toBe(true);
    for (const bad of ["0", "-1", "1.5", "abc", "../x"]) expect(RunId.safeParse(bad).success).toBe(false);
  });
});
