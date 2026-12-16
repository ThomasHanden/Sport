/** The record: only what was saved before a game counts, and only recorded prices earn a return. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFile, openStore, type Store, type Table } from "./db";
import * as kalshi from "./feeds/kalshi";
import { gradeAll } from "./flow";
import { FetchError } from "./http";
import { Calibration } from "./models/common";
import { NbaModel } from "./models/nba";
import type { Models } from "./scan";
import { direct } from "./steps";
import { OFFLINE } from "./testing/helpers";
import { madeUpLeague } from "./testing/league";
import { fakeTurso } from "./testing/turso";
import { clock, HOUR, iso, now } from "./time";
import { gradeForecasts, readRecord, settlePicks, type Settled } from "./track";

const NOW = now(), at = (hours: number) => iso(NOW + hours * HOUR);
interface Pick { type?: string; made?: number; start?: number; market?: string | null; price?: number | null; fee?: number; qty?: number; p?: number; legs?: object[] | null }
const pick = ({ type = "single", made = -30, start = -26, market = "M1", price = 0.4, fee = 1.68, qty = 100, p = 0.55, legs = null }: Pick = {}) => ({
  scan_id: "s", game_key: "NFL:g", made_at: at(made), start_utc: at(start), type, label: "Buy", bet: "bet", venue: "kalshi", market_id: market, side: "yes", url: "", qty, filled: price === null ? null : qty,
  avg_price: price, fee: price === null ? null : fee, p, p_low: p - 0.1, p_high: p + 0.1, net: 0.1, net_low: 0.03, max_buy: 0.45, quote_time: at(made), legs, family: "NFL:receptions", settled_at: null, payout: null, pnl: null, result: null,
});

let store: Store, paid: Record<string, number>;
beforeEach(async () => {
  [store, paid] = [await openFile(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "track-test-")), "t.sqlite3")), {}];
  vi.spyOn(kalshi, "settlement").mockImplementation(async (_client, market) => paid[market] ?? null);
});
afterEach(() => { store.close(); vi.restoreAllMocks(); });

/** Save some picks, settle them, and read the record. */
async function record(...picks: Pick[]) {
  await store.insert("picks", picks.map(pick));
  return { got: await settlePicks(store, OFFLINE), record: await readRecord(store), rows: await store.query<Record<string, number & string>>("SELECT * FROM picks ORDER BY pick_id") };
}

describe("settling", () => {
  it("profit uses the recorded price, size and fee", async () => {
    Object.assign(paid, { M1: 1, M2: 0 });
    const { got, rows: [a, b] } = await record({}, { market: "M2" });
    expect(got.settled).toBe(2);
    expect([a.result, b.result]).toEqual(["won", "lost"]);
    expect(a.pnl).toBeCloseTo(100 * 0.6 - 1.68, 9);
    expect(b.pnl).toBeCloseTo(-40 - 1.68, 9);
  });
  it("a refund is neither a win nor a loss", async () => {
    paid.M1 = 0.42;
    const { rows: [row] } = await record({});
    expect(row.result).toBe("refunded or split");
    expect(row.pnl).toBeCloseTo(100 * 0.02 - 1.68, 9);
  });
  it("open and recent games wait", async () => {
    expect((await record({}, { market: "M2", made: -2, start: -1 })).got).toEqual({ settled: 0, open: 1, failed: 0, next: null });
  });
  it("an exchange that fails is tried again next time", async () => {
    vi.mocked(kalshi.settlement).mockRejectedValue(new FetchError("https://example.com", "Timed out"));
    const { got, rows } = await record({});
    expect([got.failed, rows[0].settled_at]).toEqual([1, null]);
  });
  it("goes through a long list in batches, asking about each market once", async () => {
    for (let i = 0; i < 5; i++) paid[`M${i}`] = 1;
    await store.insert("picks", [0, 1, 2, 3, 4, 4, 4].map((i) => pick({ market: `M${i}` })));
    const steps: Settled[] = [];
    for (let after: number | null = 0; after !== null; after = steps.at(-1)!.next) steps.push(await settlePicks(store, OFFLINE, after, 3));
    expect(steps.map((x) => x.settled)).toEqual([3, 3, 1]);
    expect(vi.mocked(kalshi.settlement)).toHaveBeenCalledTimes(6);               // M4 falls in two batches
  });
});

describe("the record", () => {
  it("a pick saved after the start never counts", async () => {
    paid.M1 = 1;
    expect((await record({ made: -25, start: -26 })).record.settled).toBe(0);
  });
  it("the first price saved is the one that counts", async () => {
    paid.M1 = 1;
    const { record: r } = await record({ made: -30, price: 0.4 }, { made: -28, price: 0.2 });
    expect(r.settled).toBe(1);
    expect(r.byType[0].cost).toBeCloseTo(41.68, 9);
  });
  it("an idea without a price gets a result but no return", async () => {
    Object.assign(paid, { A: 1, B: 1 });
    const { record: r } = await record({ type: "idea", price: null, market: null, legs: ["A", "B"].map((market_id) => ({ text: "x", venue: "kalshi", market_id, side: "yes" })) });
    expect([r.settled, r.picks[0].result, r.byType]).toEqual([1, "won", []]);
  });
  it("an idea saved by both versions counts once", async () => {
    const legs = ["A", "B"].map((market_id) => ({ text: "x", venue: "kalshi", market_id, side: "yes" })), idea = { type: "idea", price: null, market: null, legs };
    await store.insert("picks", [pick(idea), { ...pick({ ...idea, made: -29 }), legs: JSON.stringify(legs).replace(/,(?=["{])/g, ", ").replace(/":/g, '": ') as unknown as object[] }]);      // Python's spacing
    expect((await readRecord(store)).open).toBe(1);
  });
  it("leads and buys are kept apart", async () => {
    Object.assign(paid, { M1: 1, M2: 0 });
    const { record: { byType } } = await record({}, { type: "lead", market: "M2" }), of = (name: string) => byType.find((r) => r.name === name)!;
    expect([of("single").won, of("lead").won]).toEqual([1, 0]);
    expect(of("single").needed).toBeCloseTo(0.4168, 9);
  });
  it("wins and returns are kept for each predicted chance", async () => {
    Object.assign(paid, { M1: 1, M2: 0, M3: 1 });
    const { record: { byChance } } = await record({ p: 0.55 }, { market: "M2", p: 0.58 }, { market: "M3", p: 0.91, price: 0.8, fee: 1.12 });
    expect(byChance.map((r) => [r.name, r.won])).toEqual([["50-60%", 0.5], ["80-100%", 1]]);
    expect(byChance[0].return).toBeCloseTo((100 - 2 * 41.68) / (2 * 41.68), 9);
    expect(byChance[1].profit).toBeCloseTo(20 - 1.12, 9);
  });
});

const forecast = (over: object = {}) =>
  ({ scan_id: "s", game_key: "NFL:g", made_at: at(-30), kind: "total", subject: "", stat: "", threshold: 45, p_yes: 0.5, p_low: 0, p_high: 1, play_prob: 1, half: 0, model: "m", seed: 1, inputs_hash: "h", label: "", outcome: null, ...over });
const saveGame = (game_key = "NFL:g", home = "JAX", away = "PIT", start_utc = at(-20)) => store.insert("games", [{ game_key, league: game_key.slice(0, 3), home, away, start_utc, title: "t", sources: "" }]);

describe("forecasts", () => {
  it("each line counts once, at the last forecast before the game", async () => {
    await saveGame();
    await store.insert("forecasts", [[30, 0.3], [22, 0.55], [10, 0.99]].map(([made, p_yes]) => forecast({ made_at: at(-made), p_yes, outcome: 1 })));      // the last was saved after the start
    const { graded, forecasts } = await readRecord(store);
    expect([graded, forecasts.map((b) => b.bucket), forecasts[0].forecast]).toEqual([1, ["50-60%"], 0.55]);
  });
  it("are checked against box scores", async () => {
    const model = new NbaModel(madeUpLeague()), g = model.g[0], star = model.pg.find((r) => r.game_id === g.game_id)!, key = `NBA:${g.game_id}`, models = { get: async () => model } as unknown as Models;
    await saveGame(key, g.home, g.away, iso(g.ts));
    const line = (kind: string, threshold: number, subject = "", stat = "") => forecast({ game_key: key, kind, threshold, subject, stat });
    await store.insert("forecasts", [line("winner", 1), line("margin", g.hs - g.as), line("margin", g.hs - g.as + 1), line("total", g.hs + g.as), line("total", g.hs + g.as + 1), line("team_total", g.hs, g.home), line("team_total", g.as + 1, g.away),
      line("player", star.points, star.player_id, "points"), line("player", star.points + 1, star.player_id, "points"), line("player", 1, "nobody", "points")]);
    expect(await gradeForecasts(store, OFFLINE, models, () => true)).toEqual({ graded: 0, left: 1 });               // out of time
    expect(await gradeForecasts(store, OFFLINE, models, () => false)).toEqual({ graded: 10, left: 0 });
    const rows = await store.query<{ outcome: number }>("SELECT outcome FROM forecasts ORDER BY rowid");
    expect(rows.map((r) => r.outcome)).toEqual([g.hs > g.as ? 1 : 0, 1, 0, 1, 0, 1, 0, 1, 0, -1]);               // -1: did not play
    expect((await readRecord(store)).graded).toBe(0);                             // these were saved after that game started
  });
});

describe("a hosted database", () => {
  it("is opened only when one is named, and Vercel gets no file", async () => {
    expect(await openStore({ VERCEL: "1" })).toBeNull();
  });
  it("gives the same record as a file, in few trips", async () => {
    vi.spyOn(clock, "now").mockReturnValue(NOW);
    const server = await fakeTurso("test-token"), far = (await openStore({ VERCEL: "1", TURSO_DATABASE_URL: server.url, TURSO_AUTH_TOKEN: " test-token " }))!;
    try {
      for (let i = 0; i < 40; i++) paid[`M${i}`] = i % 3 ? 1 : 0;
      const picks = Array.from({ length: 40 }, (_, i) => pick({ market: `M${i}`, p: 0.3 + i / 100 })), lines = Array.from({ length: 5000 }, (_, i) => forecast({ threshold: i, p_yes: i / 5000, outcome: i % 2 })), records = [];
      for (const db of [store, far]) {
        await db.insert("picks", picks);
        await db.insert("forecasts", lines);
        await db.insert("games", [{ game_key: "NFL:g", league: "NFL", home: "JAX", away: "PIT", start_utc: at(-20), title: "t", sources: "it's \"quoted\"" }]);
        await db.insert("feed_log", [{ scan_id: "s", game_key: null, feed: "f", ok: true, detail: "", url: "", fetched_at: undefined, source_updated_at: null, stale: false }]);
        records.push({ got: await settlePicks(db, OFFLINE), record: await readRecord(db), tables: await Promise.all((["picks", "forecasts", "games", "feed_log"] as Table[]).map((t) => db.query(`SELECT * FROM ${t}`))) });
      }
      expect(records[1]).toEqual(records[0]);
      expect([records[0].record.graded, records[0].record.settled]).toEqual([5000, 40]);
      expect(server.trips()).toBeLessThan(20);
    } finally { far.close(); await server.close(); }
  });
  it("a refused token is an error, not an empty record", async () => {
    const server = await fakeTurso("right"), far = (await openStore({ TURSO_DATABASE_URL: server.url, TURSO_AUTH_TOKEN: "wrong" }))!;
    try { await expect(readRecord(far)).rejects.toThrow(); } finally { far.close(); await server.close(); }
  });
  it("a change that fails half way leaves nothing behind", async () => {
    const server = await fakeTurso("t"), far = (await openStore({ TURSO_DATABASE_URL: server.url, TURSO_AUTH_TOKEN: "t" }))!;
    try {
      await far.insert("picks", [pick()]);
      await expect(far.change([{ sql: "UPDATE picks SET result=?", args: ["won"] }, { sql: "UPDATE nowhere SET x=?", args: [1] }])).rejects.toThrow();
      expect((await far.query<{ result: string | null }>("SELECT result FROM picks"))[0].result).toBeNull();
    } finally { far.close(); await server.close(); }
  });
});

it("grading everything from the page asks until nothing is left", async () => {
  paid.M1 = 1;
  await store.insert("picks", [pick()]);
  const call = direct({ client: OFFLINE, calib: new Calibration(), models: { get: async () => new NbaModel(madeUpLeague()) } as unknown as Models, store: async () => store, late: () => false });
  expect(await gradeAll(call)).toEqual({ settled: 1, open: 0, failed: 0, graded: 0, left: 0 });
  expect((await call("track", {})).record!.settled).toBe(1);
});
