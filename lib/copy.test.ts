/** Copying the track record keeps both sides whole, however often it runs. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyRecord } from "./copy";
import { openFile, type Store, type Table } from "./db";

let mine: Store, theirs: Store;
beforeEach(async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "copy-test-"));
  [mine, theirs] = [await openFile(path.join(folder, "mine.sqlite3")), await openFile(path.join(folder, "theirs.sqlite3"))];
});
afterEach(() => { mine.close(); theirs.close(); });

const GAME = { game_key: "NFL:g", league: "NFL", home: "JAX", away: "PIT", start_utc: "2026-12-15T01:00:00Z", title: "t", sources: "" };
const pick = (scan_id: string, over: object = {}) => ({ scan_id, game_key: "NFL:g", made_at: "2026-12-14T18:00:00Z", start_utc: GAME.start_utc, type: "single", label: "Buy", bet: "a bet", venue: "kalshi", market_id: "M1", side: "yes", settled_at: null, payout: null, pnl: null, result: null, ...over });
const line = (scan_id: string, over: object = {}) => ({ scan_id, game_key: "NFL:g", made_at: "2026-12-14T18:00:00Z", kind: "total", subject: "", stat: "", threshold: 45, p_yes: 0.5, outcome: null, ...over });
async function scan(store: Store, id: string, at = "2026-12-14T18:00:00Z") {
  await store.insert("scans", [{ scan_id: id, created_at: at, input: "x", settings: {}, app_version: "1" }]);
  await store.insert("scan_matchups", [{ scan_id: id, line: "x", status: "ready", reason: "", game_key: "NFL:g" }]);
  await store.insert("picks", [pick(id), pick(id, { market_id: "M2" })]);
  await store.insert("forecasts", [line(id), line(id, { threshold: 50 })]);
  await store.insert("quotes", [{ scan_id: id, game_key: "NFL:g", venue: "kalshi", market_id: "M1", side: "yes", book: [["0.5", "10"]] }]);
}
const count = async (store: Store, table: Table) => (await store.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;

it("copies every scan once, and leaves what is already there alone", async () => {
  await mine.insert("games", [GAME]);
  for (const id of ["a", "b"]) await scan(mine, id);
  await theirs.insert("games", [{ ...GAME, title: "theirs" }]);
  await scan(theirs, "made-there");
  expect(await copyRecord(mine, theirs)).toEqual({ scans: 2, picks: 4, had: 0 });
  expect(await copyRecord(mine, theirs)).toEqual({ scans: 0, picks: 0, had: 2 });
  for (const [table, n] of [["scans", 3], ["scan_matchups", 3], ["picks", 6], ["forecasts", 6], ["quotes", 3], ["games", 1]] as const) expect([table, await count(theirs, table)]).toEqual([table, n]);
  expect((await theirs.query<{ title: string }>("SELECT title FROM games"))[0].title).toBe("theirs");
  expect([await count(mine, "scans"), await count(mine, "picks")]).toEqual([2, 4]);
});

it("a copy that is cut short is finished the next time, with nothing twice", async () => {
  await mine.insert("games", [GAME]);
  for (const id of ["a", "b"]) await scan(mine, id, `2026-12-14T18:00:0${id === "a" ? 0 : 1}Z`);
  const insert = theirs.insert.bind(theirs);
  vi.spyOn(theirs, "insert").mockImplementation(async (table, rows) => { if (table === "quotes" && rows[0]?.scan_id === "b") throw new Error("connection lost"); return insert(table, rows); });
  await expect(copyRecord(mine, theirs)).rejects.toThrow("connection lost");
  vi.restoreAllMocks();
  expect(await copyRecord(mine, theirs)).toEqual({ scans: 1, picks: 2, had: 1 });
  expect([await count(theirs, "scans"), await count(theirs, "picks"), await count(theirs, "forecasts")]).toEqual([2, 4, 4]);
});

it("brings over results found since, but never changes one that is already there", async () => {
  await mine.insert("games", [GAME]);
  await scan(mine, "a");
  await copyRecord(mine, theirs);
  await mine.change([{ sql: "UPDATE picks SET settled_at='now', payout=1, pnl=5, result='won'", args: [] }, { sql: "UPDATE forecasts SET outcome=1 WHERE threshold=45", args: [] }]);
  await theirs.change([{ sql: "UPDATE picks SET settled_at='then', payout=0, pnl=-5, result='lost' WHERE market_id='M2'", args: [] }]);
  await copyRecord(mine, theirs);
  expect(await theirs.query("SELECT market_id, result, pnl FROM picks ORDER BY market_id")).toEqual([{ market_id: "M1", result: "won", pnl: 5 }, { market_id: "M2", result: "lost", pnl: -5 }]);
  expect(await theirs.query("SELECT threshold, outcome FROM forecasts ORDER BY threshold")).toEqual([{ threshold: 45, outcome: 1 }, { threshold: 50, outcome: null }]);
});
