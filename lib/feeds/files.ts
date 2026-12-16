/** Reading the published statistics files: one per season, as Parquet or CSV. */
import { parquetMetadata, parquetReadObjects, parquetSchema } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { commas } from "../format";
import { FetchError, type Fetched, type Source } from "../http";
import { feedStatus, type FeedStatus } from "./base";

export type Cell = string | number | boolean | null;
export type Row = Record<string, Cell>;

/** Seconds before a current-season file is checked again. Finished seasons rarely change. */
export const LIVE_AGE = 20 * 60, OLD_AGE = 60 * 24 * 3600;

const plain = (x: unknown): Cell =>
  x === undefined || x === null ? null : typeof x === "bigint" ? Number(x) : x instanceof Date ? x.toISOString() : typeof x === "number" && Number.isNaN(x) ? null : (x as Cell);

/** Rows of a Parquet file, with only the columns asked for. A column the file doesn't have comes back empty. */
export async function readParquet(body: Uint8Array, columns: readonly string[]): Promise<Row[]> {
  const file = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  const metadata = parquetMetadata(file), has = new Set(parquetSchema(metadata).children.map((c) => c.element.name));
  const rows = await parquetReadObjects({ file, metadata, compressors, columns: columns.filter((c) => has.has(c)) });
  return rows.map((r) => {
    const out: Row = {};
    for (const c of columns) out[c] = plain(r[c]);
    return out;
  });
}

/** Rows of a CSV file with a header line. Numbers are read as numbers and blanks as null. */
export function readCsv(text: string): Row[] {
  const lines: string[][] = [];
  let line: string[] = [], at = 0;
  while (at < text.length) {
    let cell = "";
    if (text[at] === '"') {
      for (at++; at < text.length; at++) {
        if (text[at] !== '"') cell += text[at];
        else if (text[at + 1] === '"') { cell += '"'; at++; }
        else { at++; break; }
      }
    } else {
      const from = at;
      while (at < text.length && text[at] !== "," && text[at] !== "\n") at++;
      cell = text.slice(from, at).replace(/\r$/, "");
    }
    line.push(cell);
    if (text[at] === "\r") at++;
    if (at >= text.length || text[at] === "\n") { lines.push(line); line = []; }
    at++;
  }
  const [head = [], ...rest] = lines;
  return rest.map((cells) => {
    const out: Row = {};
    head.forEach((name, i) => {
      const v = cells[i] ?? "";
      out[name] = v === "" || v === "NA" || v === "NaN" ? null : /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v) ? Number(v) : v;
    });
    return out;
  });
}

export interface SeasonFiles {
  base: string;
  page: string;
  /** Path with {} where the year goes. */
  path: string;
  seasons: readonly number[];
  current: number;
  columns: readonly string[];
  name: string;
  usedFor: string;
  /** Carry on without it if it can't be loaded. */
  optional?: boolean;
  /** How the detail line introduces the years. */
  years?: string;
}

/** One file for each season, joined. Adds a line to `status`, and fails only if the newest season of a needed file is missing. */
export async function loadSeasons(client: Source, f: SeasonFiles, status: FeedStatus[]): Promise<Row[]> {
  const got = await Promise.all(f.seasons.map(async (year): Promise<{ year: number; rows: Row[]; from: Fetched } | { year: number; missing: string }> => {
    try {
      const from = await client.getFile(`${f.base}/${f.path.replace("{}", String(year))}`, year >= f.current ? LIVE_AGE : OLD_AGE);
      return { year, rows: await readParquet(from.body, f.columns), from };
    } catch (err) {
      if (err instanceof FetchError) return { year, missing: `${year}: ${err.reason}` };
      throw err;
    }
  }));
  const loaded = got.filter((x) => "rows" in x), missing = got.filter((x) => "missing" in x);
  const rows = loaded.flatMap((x) => x.rows), last = loaded.at(-1)?.from, newest = Math.max(...f.seasons);
  const ok = loaded.length > 0 && !missing.some((m) => m.year === newest);
  let detail = `${commas(rows.length)} rows, ${f.years ?? "seasons"} ${f.seasons.join(", ")}`;
  if (missing.length) detail += ". Missing " + missing.map((m) => m.missing).join("; ");
  if (last?.stale) detail += ". " + last.note;
  status.push(feedStatus(f.name, ok, detail, {
    url: last?.url ?? f.page, fetched_at: last?.fetchedAt ?? null, source_updated_at: last?.sourceUpdatedAt ?? null, stale: last?.stale ?? false, used_for: f.usedFor,
  }));
  if (!ok && !f.optional) throw new FetchError(f.base, `${f.name} unavailable (${missing.map((m) => m.missing).join("; ") || "no rows"})`);
  return rows;
}
