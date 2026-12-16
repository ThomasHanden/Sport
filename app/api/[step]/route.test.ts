/** The server route turns away what it should, and never says more than it should about a failure. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as route from "./route";

beforeEach(() => { vi.stubEnv("SPORTSCAN_DATA", fs.mkdtempSync(path.join(os.tmpdir(), "route-test-"))); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const post = async (step: string, body: string, type = "application/json") => {
  const got = await route.POST(new Request(`http://localhost/api/${step}`, { method: "POST", headers: type ? { "content-type": type } : {}, body }), { params: Promise.resolve({ step }) });
  return [got.status, await got.json()];
};

it("only answers POST, and stops well before Vercel would stop it", () => {
  expect(Object.keys(route).sort()).toEqual(["POST", "maxDuration"]);
  expect(route.maxDuration).toBe(300);
});
it.each(["nothing", "constructor", "__proto__", "toString"])("has no step called %s", async (step) => expect(await post(step, "{}")).toEqual([404, { error: "There is no such step" }]));
it.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"])("refuses %s, the kinds another website could send without asking", async (type) => {
  expect((await post("track", "{}", type))[0]).toBe(415);
});
it("gives a reason for a request that makes no sense", async () => {
  expect(await post("resolve", "{oops")).toEqual([400, { error: "The request was not valid JSON" }]);
  expect(await post("resolve", JSON.stringify({ text: 5, settings: {} }))).toEqual([400, { error: "body.text is not valid text" }]);
  expect(await post("game", JSON.stringify({ scan: "000000000000", league: "NFL", game_id: "../../x", settings: {}, overrides: {} }))).toEqual([400, { error: "body.game_id is not valid text" }]);
});
it("does a step and answers in plain JSON", async () => {
  expect(await post("track", "{}", "application/json; charset=utf-8")).toEqual([200, { record: expect.objectContaining({ settled: 0, open: 0, picks: [] }), missing: "" }]);
});
it("keeps the details of a failure in the server's log", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("TURSO_DATABASE_URL", "https://secret-name.invalid");
  vi.resetModules();
  const fresh = await import("./route"), got = await fresh.POST(new Request("http://localhost/api/track", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), { params: Promise.resolve({ step: "track" }) });
  expect([got.status, await got.text()]).toEqual([500, '{"error":"Something went wrong on the server. Its log has the details"}']);
  expect(log).toHaveBeenCalledOnce();
});
