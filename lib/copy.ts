/** Copy the track record from one database to another, such as from the file on this computer to the one Vercel uses. */
import type { Store, Table } from "./db";
import { groupBy } from "./numeric";

/** Everything one scan saved, apart from the scan itself. Rows with a number of their own get a new one. */
const PARTS: [Table, string?][] = [["scan_matchups"], ["feed_log"], ["forecasts"], ["quotes", "quote_id"], ["picks", "pick_id"]];
type Row = Record<string, string | number | null>;

/** Copies the scans `to` doesn't have. Scans already there are left alone, so this can be run again at any time. */
export async function copyRecord(from: Store, to: Store, say: (text: string) => void = () => {}): Promise<{ scans: number; picks: number; had: number }> {
  const ids = async (store: Store) => (await store.query<{ scan_id: string }>("SELECT scan_id FROM scans ORDER BY created_at")).map((r) => r.scan_id);
  const have = new Set(await ids(to)), mine = await ids(from), todo = mine.filter((id) => !have.has(id)), out = { scans: todo.length, picks: 0, had: mine.length - todo.length };
  const known = new Set((await to.query<{ game_key: string }>("SELECT game_key FROM games")).map((r) => r.game_key));
  await to.insert("games", (await from.query<Row>("SELECT * FROM games")).filter((g) => !known.has(String(g.game_key))));
  for (const [i, id] of todo.entries()) {
    // The scan's own row goes last. Without it, anything already there is half of a copy that was cut short.
    await to.change(PARTS.map(([table]) => ({ sql: `DELETE FROM ${table} WHERE scan_id = ?`, args: [id] })));
    for (const [table, own] of PARTS) {
      const rows = (await from.query<Row>(`SELECT * FROM ${table} WHERE scan_id = ?`, [id])).map((r) => (own ? Object.fromEntries(Object.entries(r).filter(([k]) => k !== own)) : r));
      await to.insert(table, rows);
      if (table === "picks") out.picks += rows.length;
    }
    await to.insert("scans", await from.query<Row>("SELECT * FROM scans WHERE scan_id = ?", [id]));
    say(`Copied ${i + 1} of ${todo.length} scans`);
  }
  await results(from, to);
  return out;
}

/** Bring over results found since an earlier copy. A result `to` already has stays as it is. */
async function results(from: Store, to: Store): Promise<void> {
  const same = "scan_id = ? AND type = ? AND bet = ? AND COALESCE(market_id, '') = ? AND COALESCE(side, '') = ?";
  const open = new Set((await to.query<{ scan_id: string }>("SELECT DISTINCT scan_id FROM picks WHERE settled_at IS NULL")).map((r) => r.scan_id));
  const done = (await from.query<Row>("SELECT * FROM picks WHERE settled_at IS NOT NULL")).filter((r) => open.has(String(r.scan_id)));
  await to.change(done.map((r) => ({
    sql: `UPDATE picks SET settled_at = ?, payout = ?, pnl = ?, result = ? WHERE settled_at IS NULL AND ${same}`,
    args: [r.settled_at, r.payout, r.pnl, r.result, r.scan_id, r.type, r.bet, r.market_id ?? "", r.side ?? ""],
  })));
  const waiting = new Set((await to.query<{ game_key: string }>("SELECT DISTINCT game_key FROM forecasts WHERE outcome IS NULL")).map((r) => r.game_key));
  const graded = (await from.query<Row>("SELECT DISTINCT game_key, kind, subject, stat, threshold, outcome FROM forecasts WHERE outcome IS NOT NULL")).filter((r) => waiting.has(String(r.game_key)));
  for (const lines of groupBy(graded, (r) => r.game_key).values()) {
    await to.change(lines.map((r) => ({
      sql: "UPDATE forecasts SET outcome = ? WHERE outcome IS NULL AND game_key = ? AND kind = ? AND subject = ? AND stat = ? AND threshold = ?", args: [r.outcome, r.game_key, r.kind, r.subject, r.stat, r.threshold],
    })));
  }
}
