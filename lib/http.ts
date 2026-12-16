/**
 * GET-only HTTP client.
 *
 * This is the app's only route to the network. It has no method that can place an order, request a quote or change
 * anything on an exchange, and it refuses hosts that are not on the list below. It runs on the server only.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { iso, now, parseIso, type Time } from "./time";

export const USER_AGENT = "sports-research/1.0 (read-only)";

/** Host -> most requests per second we allow ourselves. */
export const ALLOWED_HOSTS: Readonly<Record<string, number>> = {
  "external-api.kalshi.com": 12,
  "gateway.polymarket.us": 18,
  "gamma-api.polymarket.com": 8,
  "clob.polymarket.com": 12,
  "github.com": 5,
  "objects.githubusercontent.com": 10,
  "release-assets.githubusercontent.com": 10,
  "api.open-meteo.com": 5,
  "api.the-odds-api.com": 3,
};
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Vercel keeps no files between visits, so there the cache is a temporary folder. */
export const CACHE_DIR = process.env.VERCEL ? path.join(os.tmpdir(), "sports-research-cache")
  : path.join(process.env.SPORTSCAN_DATA || path.join(process.cwd(), "data"), "cache");

/** Never show or log an API key. */
export const redact = (url: string): string => url.replace(/apiKey=[^&]*/g, "apiKey=REDACTED");

/** A request that failed after retries. `reason` is safe to show. */
export class FetchError extends Error {
  readonly url: string;
  constructor(url: string, readonly reason: string, readonly status: number | null = null) {
    super(`${reason} (${hostOf(url)})`);
    this.name = "FetchError";
    this.url = redact(url);
  }
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return "URL"; }
}

export interface Fetched {
  url: string;
  body: Uint8Array;
  fetchedAt: Time;
  sourceUpdatedAt: Time | null;
  fromCache: boolean;
  stale: boolean;
  note: string;
}

export type Params = Record<string, string | number | readonly string[] | null | undefined>;

export const jsonBody = <T = any>(got: Fetched): T => JSON.parse(new TextDecoder().decode(got.body)) as T;

/** An address with its query, written the way Python's urlencode does so both versions share one cache. */
export function buildUrl(url: string, params?: Params): string {
  const quote = (x: string) => encodeURIComponent(x).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, "+");
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === null || value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) parts.push(`${quote(key)}=${quote(String(v))}`);
  }
  return parts.length ? `${url}?${parts.join("&")}` : url;
}

export interface GetOptions {
  params?: Params;
  /** Seconds a cached copy stays good. 0 always asks the source. */
  maxAge?: number;
  headers?: Record<string, string>;
  /** How many places in the request queue this takes, for addresses that charge more. */
  weight?: number;
}

/** What the rest of the app needs from a client. The comparison with Python replays recorded answers through the same shape. */
export interface Source {
  getJson(url: string, opts?: GetOptions): Promise<Fetched>;
  getFile(url: string, maxAge: number, headers?: Record<string, string>): Promise<Fetched>;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export interface ClientOptions {
  cacheDir?: string;
  retries?: number;
  /** Seconds to wait for one answer. */
  timeout?: number;
  /** Share of the allowed request pace to use. Below 1 when several requests run side by side. */
  pace?: number;
  /** When to stop asking for anything new, so a function ends before Vercel ends it. */
  deadline?: Time;
  fetch?: typeof fetch;
}

export class Client implements Source {
  private readonly cacheDir: string;
  private readonly retries: number;
  private readonly timeout: number;
  private readonly pace: number;
  private readonly fetch: typeof fetch;
  readonly deadline: Time;
  private readonly next = new Map<string, number>();

  constructor(opts: ClientOptions = {}) {
    this.cacheDir = opts.cacheDir ?? CACHE_DIR;
    this.retries = opts.retries ?? 5;
    this.timeout = opts.timeout ?? 30;
    this.pace = opts.pace ?? 1;
    this.deadline = opts.deadline ?? Infinity;
    this.fetch = opts.fetch ?? fetch;
  }

  // -- transport ---------------------------------------------------------------------------
  /** Hold the caller until its turn. A request the host charges more for takes up more of the line. */
  private async turn(url: string, host: string, weight: number): Promise<void> {
    const at = performance.now(), slot = Math.max(at, this.next.get(host) ?? 0);
    if (Date.now() + (slot - at) >= this.deadline) throw new FetchError(url, "Stopped to stay inside the time limit");
    this.next.set(host, slot + (1000 * weight) / (ALLOWED_HOSTS[host] * this.pace));
    if (slot > at) await sleep(slot - at);
  }

  /** One GET, following redirects by hand so every hop is checked against the host list. */
  private async send(url: string, headers: Record<string, string>, weight: number): Promise<Response> {
    for (let hop = 0; hop < 6; hop++) {
      let target: URL | null = null;
      try { target = new URL(url); } catch { /* reported below */ }
      if (!target || target.protocol !== "https:" || !Object.hasOwn(ALLOWED_HOSTS, target.host)) {
        throw new FetchError(url, `Blocked: ${target?.host || "URL"} is not an approved host`);
      }
      await this.turn(url, target.host, weight);
      const wait = Math.max(1, Math.min(this.timeout * 1000, this.deadline - Date.now()));
      const resp = await this.fetch(url, { method: "GET", headers, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(wait) });
      const onward = resp.headers.get("location");
      if (REDIRECTS.has(resp.status) && onward) {
        await resp.body?.cancel();
        url = new URL(onward, url).toString();
        continue;
      }
      return resp;
    }
    throw new FetchError(url, "Too many redirects");
  }

  private async get(url: string, headers: Record<string, string>, weight = 1): Promise<{ resp: Response; body: Uint8Array }> {
    let delay = 600, reason = "No response", status: number | null = null;
    for (let attempt = 0; attempt < this.retries; attempt++) {
      try {
        const resp = await this.send(url, headers, weight);
        const body = new Uint8Array(await resp.arrayBuffer());
        if (!RETRY_STATUS.has(resp.status)) return { resp, body };
        status = resp.status;
        reason = status === 429 ? "Rate limited (429)" : `Server error (${status})`;
        const wait = resp.headers.get("retry-after") ?? "";
        if (/^\d+$/.test(wait)) delay = Math.max(delay, Math.min(Number(wait), 20) * 1000);
      } catch (err) {
        if (err instanceof FetchError) throw err;
        status = null;
        reason = err instanceof Error && err.name === "TimeoutError" ? "Timed out" : "Could not connect";
      }
      if (attempt + 1 < this.retries) {
        const pause = delay * (1 + Math.random() * 0.4);
        if (Date.now() + pause >= this.deadline) throw new FetchError(url, `${reason}, and the time limit was close`, status);
        await sleep(pause);
        delay = Math.min(delay * 2, 12_000);
      }
    }
    throw new FetchError(url, `${reason} after ${this.retries} tries`, status);
  }

  // -- public ------------------------------------------------------------------------------
  async getJson(url: string, opts: GetOptions = {}): Promise<Fetched> {
    const full = buildUrl(url, opts.params), headers = { "User-Agent": USER_AGENT, Accept: "application/json", ...opts.headers };
    let out: Fetched;
    if (opts.maxAge) {
      out = await this.getFile(full, opts.maxAge, headers);
    } else {
      const { resp, body } = await this.get(full, headers, opts.weight);
      if (resp.status !== 200) throw new FetchError(full, `HTTP ${resp.status}`, resp.status);
      out = { url: redact(full), body, fetchedAt: now(), sourceUpdatedAt: httpDate(resp.headers.get("last-modified")), fromCache: false, stale: false, note: "" };
    }
    try { jsonBody(out); } catch { throw new FetchError(full, "The response was not valid JSON"); }
    return out;
  }

  /** Fetch with a disk cache. If the source is down, gives the old copy marked stale. */
  async getFile(url: string, maxAge: number, headers: Record<string, string> = {}): Promise<Fetched> {
    const base = path.join(this.cacheDir, createHash("sha1").update(url).digest("hex")), bodyPath = base + ".bin", metaPath = base + ".json";
    let meta: { fetched_at?: string; etag?: string | null; source_updated_at?: string | null } = {};
    try {
      await fs.access(bodyPath);
      meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
    } catch { /* nothing usable on disk */ }
    const fetchedAt = parseIso(meta.fetched_at), sourceUpdatedAt = parseIso(meta.source_updated_at);
    const cached = async (at: Time, over: Partial<Fetched> = {}): Promise<Fetched> =>
      ({ url: redact(url), body: new Uint8Array(await fs.readFile(bodyPath)), fetchedAt: at, sourceUpdatedAt, fromCache: true, stale: false, note: "", ...over });
    if (fetchedAt !== null && now() - fetchedAt < maxAge * 1000) return cached(fetchedAt);
    const send: Record<string, string> = { "User-Agent": USER_AGENT, ...headers };
    if (fetchedAt !== null && meta.etag) send["If-None-Match"] = meta.etag;
    let resp: Response, body: Uint8Array;
    try {
      ({ resp, body } = await this.get(url, send));
      if (resp.status !== 200 && resp.status !== 304) throw new FetchError(url, `HTTP ${resp.status}`, resp.status);
    } catch (err) {
      // 404 means the file does not exist, so an old copy would be misleading.
      if (err instanceof FetchError && fetchedAt !== null && err.status !== 404) {
        return cached(fetchedAt, { stale: true, note: `${err.reason}; using the copy from ${meta.fetched_at}` });
      }
      throw err;
    }
    const at = now();
    if (resp.status === 304) {
      await this.write(metaPath, JSON.stringify({ ...meta, fetched_at: iso(at) }));
      return cached(at);
    }
    const updated = httpDate(resp.headers.get("last-modified"));
    await this.write(bodyPath, body);
    await this.write(metaPath, JSON.stringify({ url: redact(url), fetched_at: iso(at), etag: resp.headers.get("etag"), source_updated_at: iso(updated), bytes: body.length }));
    return { url: redact(url), body, fetchedAt: at, sourceUpdatedAt: updated, fromCache: false, stale: false, note: "" };
  }

  /** Write beside the file and swap it in, so nobody reads half a file. A full or read-only disk only costs the cache. */
  private async write(file: string, data: Uint8Array | string): Promise<void> {
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await fs.mkdir(this.cacheDir, { recursive: true });
      await fs.writeFile(temp, data);
      await fs.rename(temp, file);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => undefined);
    }
  }
}

function httpDate(value: string | null): Time | null {
  const t = value ? Date.parse(value) : NaN;
  return Number.isNaN(t) ? null : t;
}
