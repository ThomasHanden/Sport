/** The app can only read, only from approved hosts, and it degrades instead of crashing. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client, jsonBody, USER_AGENT } from "./http";

const ROOT = path.join(import.meta.dirname, "..");
/** Every source file of the app, without tests and their helpers. */
const CODE = ["app", "components", "lib", "scripts"].flatMap((dir) => (fs.existsSync(path.join(ROOT, dir)) ? fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((f) => path.join(dir, f)) : []))
  .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.ts$/.test(f) && !f.startsWith(path.join("lib", "testing"))).map((name) => ({ name, text: fs.readFileSync(path.join(ROOT, name), "utf8") }));

const reply = (status = 200, body = "{}", headers: Record<string, string> = {}) => new Response(status === 304 ? null : body, { status, headers });
let replies: (Response | Error)[] = [], calls: { url: string; init?: RequestInit }[] = [], cacheDir = "", client: Client;
beforeEach(() => {
  [replies, calls, cacheDir] = [[], [], fs.mkdtempSync(path.join(os.tmpdir(), "http-test-"))];
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 400 });
  client = new Client({
    cacheDir, retries: 2, fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const r = replies.shift()!;
      if (r instanceof Error) throw r;
      return r;
    }) as typeof fetch,
  });
  return () => { vi.useRealTimers(); vi.restoreAllMocks(); };
});
const KALSHI = "https://external-api.kalshi.com/x", FILE = "https://github.com/data.csv";
const text = (body: Uint8Array) => new TextDecoder().decode(body);

describe("read-only", () => {
  it("there is code to check", () => expect(CODE.length).toBeGreaterThan(30));
  it.each(CODE.map((f) => [f.name, f.text]))("%s cannot write to an exchange", (name, code) => {
    // The page asks this app's own server for each step with POST. Nothing else may use anything but GET.
    if (name !== path.join("components", "api.ts")) expect(code).not.toMatch(/method\s*:\s*["'`](POST|PUT|PATCH|DELETE)/);
    expect(code).not.toMatch(/\.(post|put|patch)\(/);
  });
  it.each(CODE.map((f) => [f.name, f.text]))("%s reaches the network only through the client", (name, code) => {
    expect(code).not.toMatch(/from\s+["'](node:)?(https?|net|tls|dgram|undici|axios|ws)["']/);
    if (name !== path.join("lib", "http.ts") && name !== path.join("components", "api.ts")) expect(code).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/);
  });
  it("the page only ever calls this app's own server", () => {
    const api = CODE.find((f) => f.name === path.join("components", "api.ts"));
    if (api) expect(api.text.match(/fetch\([^,]*/g)).toEqual(["fetch(`/api/${name}`"]);
  });
  it("the models never read the clock, so the same data always gives the same forecast", () => {
    for (const name of ["nfl", "nba", "common"]) expect(CODE.find((f) => f.name === path.join("lib", "models", name + ".ts"))!.text).not.toMatch(/Date\.now|new Date\(\)|\bnow\(\)/);
  });
  it("the client has no way to send data", () => {
    expect(Object.getOwnPropertyNames(Client.prototype).filter((k) => /post|put|patch|delete|send/i.test(k))).toEqual(["send"]);      // 'send' makes one GET
  });
  it("every request is a GET that says only what the app is", async () => {
    replies = [reply()];
    await client.getJson(KALSHI);
    expect(calls[0].init).toMatchObject({ method: "GET", headers: { "User-Agent": USER_AGENT } });
    expect(calls[0].init!.body).toBeUndefined();
  });
  it.each(["https://example.com/x", "http://external-api.kalshi.com/x", "https://kalshi.com.evil.test/x", "not an address"])("refuses %s", async (url) => {
    await expect(client.getJson(url)).rejects.toThrow("not an approved host");
    expect(calls).toEqual([]);
  });
  it("redirects are checked too", async () => {
    replies = [reply(302, "", { location: "https://example.com/elsewhere" })];
    await expect(client.getJson("https://github.com/file")).rejects.toThrow("not an approved host");
    expect(calls).toHaveLength(1);
  });
});

describe("failures", () => {
  it("it retries, then gives a plain reason", async () => {
    replies = [reply(503), reply(503)];
    await expect(client.getJson(KALSHI)).rejects.toMatchObject({ reason: "Server error (503) after 2 tries" });
    expect(calls).toHaveLength(2);
  });
  it("a dropped connection recovers", async () => {
    replies = [new TypeError("fetch failed"), reply(200, '{"a": 1}')];
    expect(jsonBody(await client.getJson(KALSHI))).toEqual({ a: 1 });
  });
  it("a source that goes down falls back to the saved copy and says so", async () => {
    replies = [reply(200, "old"), reply(500), reply(500)];
    expect(text((await client.getFile(FILE, 0)).body)).toBe("old");
    const again = await client.getFile(FILE, 0);
    expect([text(again.body), again.stale]).toEqual(["old", true]);
    expect(again.note).toContain("Server error");
  });
  it("a missing file is not papered over", async () => {
    replies = [reply(200, "old"), reply(404)];
    await client.getFile(FILE, 0);
    await expect(client.getFile(FILE, 0)).rejects.toMatchObject({ status: 404 });
  });
  it("an unchanged file is not downloaded twice", async () => {
    replies = [reply(200, "same", { etag: '"1"' }), reply(304)];
    await client.getFile(FILE, 0);
    const again = await client.getFile(FILE, 0);
    expect([text(again.body), again.fromCache, again.stale]).toEqual(["same", true, false]);
    expect((calls[1].init!.headers as Record<string, string>)["If-None-Match"]).toBe('"1"');
  });
  it("an answer that is not JSON is refused", async () => {
    replies = [reply(200, "<html>")];
    await expect(client.getJson(KALSHI)).rejects.toMatchObject({ reason: "The response was not valid JSON" });
  });
  it("nothing new is asked once time is up", async () => {
    const late = new Client({ cacheDir, deadline: Date.now() - 1, fetch: (() => { throw new Error("asked anyway"); }) as typeof fetch });
    await expect(late.getJson(KALSHI)).rejects.toMatchObject({ reason: "Stopped to stay inside the time limit" });
  });
  it("a key never reaches the disk or an error", async () => {
    const url = "https://api.the-odds-api.com/v4/sports?apiKey=SECRET&x=1";
    replies = [reply(200, "[]"), reply(401)];
    await client.getJson(url, { maxAge: 60 });
    const saved = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json")).map((f) => fs.readFileSync(path.join(cacheDir, f), "utf8"));
    expect(saved.join()).toContain("REDACTED");
    expect(saved.join()).not.toContain("SECRET");
    const err = await client.getJson(url).catch((e) => e);
    expect([err.message, err.url].join()).not.toContain("SECRET");
  });
});
