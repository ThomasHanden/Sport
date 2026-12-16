/** Recorded downloads, played back in place of the network so both versions of the app see the same inputs. */
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { buildUrl, FetchError, redact, type Fetched, type GetOptions, type Source } from "../../lib/http";
import type { Settings } from "../../lib/settings";
import { parseIso } from "../../lib/time";

/** One press of the Scan button. */
export interface Run {
  name: string;
  settings: Settings;
  lines: string[];
  overrides: Record<string, string>;
}

type Entry = { error: string; status: number | null } | { fetched_at: string; source_updated_at: string | null; from_cache: boolean; stale: boolean; note: string; body: string };

export const RECORDINGS = path.join(import.meta.dirname, "../../data/compare");

export class Tape implements Source {
  readonly clock: number;
  readonly runs: Run[];
  readonly asked = new Set<string>();
  private readonly entries: Record<string, Entry>;

  constructor(readonly folder: string) {
    const raw = JSON.parse(fs.readFileSync(path.join(folder, "tape.json"), "utf8"));
    this.entries = raw.entries;
    this.runs = raw.meta.runs;
    this.clock = parseIso(raw.meta.clock)!;
  }

  async getFile(url: string): Promise<Fetched> {
    const key = redact(url), e = this.entries[key];
    if (!e) throw new Error("Not on the tape: " + key);
    this.asked.add(key);
    if ("error" in e) throw new FetchError(url, e.error, e.status);
    const body = new Uint8Array(gunzipSync(fs.readFileSync(path.join(this.folder, "bodies", e.body))));
    return { url: key, body, fetchedAt: parseIso(e.fetched_at)!, sourceUpdatedAt: parseIso(e.source_updated_at), fromCache: e.from_cache, stale: e.stale, note: e.note };
  }

  getJson(url: string, opts: GetOptions = {}): Promise<Fetched> {
    return this.getFile(buildUrl(url, opts.params));
  }
}
