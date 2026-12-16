/**
 * Storage: what was forecast, at what price, when, and what happened. Server only.
 *
 * The tables are the same as the Python version's, so on this computer both versions share data/sportscan.sqlite3. Vercel
 * keeps no files, so there the same tables live in a Turso database named by two environment variables.
 *
 * A row only counts toward the track record if it was saved before the game started.
 */
import fs from "node:fs";
import path from "node:path";
import type { Client, InStatement, InValue, Row } from "@libsql/client";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS scans (
    scan_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, input TEXT NOT NULL, settings TEXT NOT NULL, app_version TEXT);
CREATE TABLE IF NOT EXISTS scan_matchups (
    scan_id TEXT NOT NULL, line TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, game_key TEXT);
CREATE TABLE IF NOT EXISTS games (
    game_key TEXT PRIMARY KEY, league TEXT, home TEXT, away TEXT, start_utc TEXT NOT NULL, title TEXT, sources TEXT);
CREATE TABLE IF NOT EXISTS feed_log (
    scan_id TEXT NOT NULL, game_key TEXT, feed TEXT, ok INTEGER, detail TEXT, url TEXT, fetched_at TEXT,
    source_updated_at TEXT, stale INTEGER);
CREATE TABLE IF NOT EXISTS forecasts (
    scan_id TEXT NOT NULL, game_key TEXT NOT NULL, made_at TEXT NOT NULL, kind TEXT, subject TEXT, stat TEXT,
    threshold INTEGER, p_yes REAL, p_low REAL, p_high REAL, play_prob REAL, half REAL, model TEXT, seed INTEGER,
    inputs_hash TEXT, label TEXT, outcome REAL);
CREATE INDEX IF NOT EXISTS ix_forecasts ON forecasts (game_key, kind, subject, stat, threshold);
CREATE TABLE IF NOT EXISTS quotes (
    quote_id INTEGER PRIMARY KEY, scan_id TEXT NOT NULL, game_key TEXT NOT NULL, venue TEXT, market_id TEXT, side TEXT,
    fetched_at TEXT, best_ask REAL, bid REAL, depth REAL, full_book INTEGER, book TEXT);
CREATE INDEX IF NOT EXISTS ix_quotes ON quotes (game_key, venue, market_id);
CREATE TABLE IF NOT EXISTS picks (
    pick_id INTEGER PRIMARY KEY, scan_id TEXT NOT NULL, game_key TEXT NOT NULL, made_at TEXT NOT NULL, start_utc TEXT NOT NULL,
    type TEXT NOT NULL, label TEXT NOT NULL, bet TEXT, venue TEXT, market_id TEXT, side TEXT, url TEXT, qty INTEGER,
    filled REAL, avg_price REAL, fee REAL, p REAL, p_low REAL, p_high REAL, net REAL, net_low REAL, max_buy REAL,
    quote_time TEXT, legs TEXT, family TEXT, settled_at TEXT, payout REAL, pnl REAL, result TEXT);
CREATE INDEX IF NOT EXISTS ix_picks ON picks (settled_at, start_utc);
`;
export const TABLES = ["scans", "scan_matchups", "games", "feed_log", "forecasts", "quotes", "picks"] as const;
export type Table = (typeof TABLES)[number];
/** Values one statement may carry, and text one request may carry. Both are well inside what SQLite and Turso accept. */
const MAX_VALUES = 8000, MAX_TEXT = 1_000_000;

type Value = string | number | boolean | null | undefined | object;
const plain = (x: Value): InValue => (x === undefined ? null : typeof x === "boolean" ? Number(x) : x !== null && typeof x === "object" ? JSON.stringify(x) : x);

export class Store {
  private ready: Promise<unknown> | null = null;

  constructor(private readonly client: Client, readonly local: boolean) {}

  /** Make the tables the first time anything is read or written. A failure is tried again next time. */
  private async open(): Promise<Client> {
    this.ready ??= (async () => {
      if (this.local) await this.client.execute("PRAGMA journal_mode=WAL");
      await this.client.executeMultiple(SCHEMA);
    })();
    try { await this.ready; } catch (err) { this.ready = null; throw err; }
    return this.client;
  }

  /** Write rows, many to a statement, in as few round trips as the size allows. Every row must have the first one's columns. */
  async insert(table: Table, rows: readonly Record<string, Value>[]): Promise<number> {
    if (!rows.length) return 0;
    const client = await this.open(), cols = Object.keys(rows[0]), most = Math.floor(MAX_VALUES / cols.length), slots = `(${cols.map(() => "?").join(",")})`;
    const head = `INSERT OR REPLACE INTO ${table} (${cols.join(",")}) VALUES `;
    let args: InValue[] = [], batch: InStatement[] = [], carried = 0;
    const close = () => { if (args.length) batch.push({ sql: head + Array(args.length / cols.length).fill(slots).join(","), args }); args = []; };
    for (const row of rows) {
      const values = cols.map((c) => plain(row[c])), size = values.reduce<number>((n, v) => n + (typeof v === "string" ? v.length : 8), 0);
      if (carried && carried + size > MAX_TEXT) {
        close();
        await client.batch(batch, "write");
        [batch, carried] = [[], 0];
      }
      if (args.length >= most * cols.length) close();
      args.push(...values);
      carried += size;
    }
    close();
    await client.batch(batch, "write");
    return rows.length;
  }

  async query<T = Row>(sql: string, args: InValue[] = []): Promise<T[]> {
    const got = await (await this.open()).execute({ sql, args });
    return got.rows.map((r) => Object.fromEntries(got.columns.map((c) => [c, r[c]]))) as T[];
  }

  /** Run many changes together, so they all happen or none does. */
  async change(statements: { sql: string; args: InValue[] }[]): Promise<void> {
    if (statements.length) await (await this.open()).batch(statements, "write");
  }

  close(): void {
    this.client.close();
  }
}

export const databaseFile = (): string => path.join(process.env.SPORTSCAN_DATA || path.join(process.cwd(), "data"), "sportscan.sqlite3");

/**
 * The database the environment names, or the file on this computer. Null on Vercel until a database is added.
 *
 * The client for files includes a compiled part that Vercel doesn't need, so each kind is loaded only when used.
 */
export async function openStore(env: Partial<Record<string, string>> = process.env): Promise<Store | null> {
  const url = env.TURSO_DATABASE_URL?.trim();
  if (url) {
    const { createClient } = await import("@libsql/client/web");
    return new Store(createClient({ url, authToken: env.TURSO_AUTH_TOKEN?.trim() }), false);
  }
  if (env.VERCEL) return null;
  const file = databaseFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return openFile(file);
}

export async function openFile(file: string): Promise<Store> {
  const { createClient } = await import("@libsql/client");
  return new Store(createClient({ url: "file:" + file, timeout: 30_000 }), true);   // wait for the Python version to finish writing
}
