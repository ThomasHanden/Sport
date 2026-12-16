/**
 * Runs a scan as a series of short requests and keeps what has come back so far.
 *
 * The page, the command line and the comparison with Python all go through here. `call` is how they ask for a step: over
 * the network from the page, directly from the others. Runs in the browser, so it only borrows types from the server.
 */
import { mapLimit } from "./async";
import { gameCodes, matchCombos, type Matched } from "./combos";
import { betKey } from "./contracts";
import { feedStatus, gameKey, type FeedStatus } from "./feeds/base";
import { bestPrice, MAX_COMBOS, MAX_DOUBTS, POOL, shown, verdictOf, type ComboSearch, type GameResult, type MarketRow, type ParlayData, type ResolvedLine } from "./results";
import type { Settings } from "./settings";
import type { Call, Output } from "./steps";
import { now, type Time } from "./time";

/** Requests of one kind running side by side. The server paces its own requests to the exchanges for this many. */
export const AT_ONCE = 2;
/** Close misses that also get a lineup what-if. */
const NEAR_WHATIFS = 6;

/** Player id -> what the user says about tonight. */
export type Lineup = Record<string, "out" | "active">;

/** A scan, complete or still running. */
export interface Scan {
  id: string;
  at: Time;
  settings: Settings;
  lineup: Lineup;
  lines: ResolvedLine[];
  /** Finished games, in the order they were typed. */
  games: GameResult[];
  /** Game id -> why its request failed. */
  failed: Record<string, string>;
  quoted: ParlayData[];
  ideas: ParlayData[];
  search: ComboSearch | null;
  dropped: string[];
  /** Feeds read before the games, after them, and by the last price refresh. */
  before: FeedStatus[];
  after: FeedStatus[];
  refreshed: FeedStatus[];
  /** Why this scan is missing from the track record. */
  unsaved: string;
  /** What is running now, in words, and how much is done. */
  busy: string[];
  share: number;
  done: boolean;
}

export const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Twelve characters that name one press of the Scan button in the saved record. */
const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");

export const newScan = (lines: ResolvedLine[], before: FeedStatus[], settings: Settings, lineup: Lineup = {}): Scan => ({
  id: newId(), at: now(), settings, lineup, lines, before, games: [], failed: {}, quoted: [], ideas: [], search: null, dropped: [], after: [], refreshed: [], unsaved: "", busy: [], share: 0, done: false,
});

/** Settle each "Which game?" with the one picked. A game picked twice is scanned once. */
export function choose(lines: readonly ResolvedLine[], picks: Readonly<Record<number, number>>): ResolvedLine[] {
  const seen = new Map(lines.filter((r) => r.status === "ready").map((r) => [r.games[0].game_id, r.line]));
  return lines.map((r, i): ResolvedLine => {
    if (r.status !== "choose") return r;
    const game = r.games[picks[i] ?? 0], first = seen.get(game.game_id);
    if (first !== undefined) return { line: r.line, status: "skipped", games: [], reason: `Same game as '${first}'` };
    seen.set(game.game_id, r.line);
    return { line: r.line, status: "ready", games: [game], reason: "" };
  });
}

/** Every feed the scan used, each once. */
export function feeds(scan: Scan): FeedStatus[] {
  const out = new Map<string, FeedStatus>();
  for (const s of [...scan.before, ...scan.games.flatMap((g) => g.status), ...scan.after, ...scan.refreshed]) if (!out.has(`${s.name}|${s.detail}`)) out.set(`${s.name}|${s.detail}`, s);
  return [...out.values()];
}

/** Do the whole scan. `show` gets a fresh copy every time something new is known. A step that fails never stops the rest. */
export async function runScan(call: Call, begun: Scan, show: (scan: Scan) => void = () => {}): Promise<Scan> {
  let scan = begun;
  const { id, settings, lineup } = scan, ready = scan.lines.flatMap((r) => (r.status === "ready" ? r.games : []));
  const set = (change: Partial<Scan>) => { show((scan = { ...scan, ...change })); };
  const saved = (unsaved: string) => { if (unsaved && !scan.unsaved) set({ unsaved }); };
  const missing = (name: string, err: unknown, used_for: string) => set({ after: [...scan.after, feedStatus(name, false, reasonOf(err), { used_for })] });
  /** Do some work while its description is on show, then move the progress bar on. */
  const doing = async (words: string, share: number, work: () => Promise<void>) => {
    set({ busy: [...scan.busy, words] });
    try { await work(); } finally { set({ busy: scan.busy.filter((x) => x !== words), share: Math.min(scan.share + share, 1) }); }
  };

  const asked = scan.lines.map(({ line, status, reason, games }) => ({ line, status, reason, game_key: status === "ready" ? gameKey(games[0]) : null }));
  const start = call("start", { scan: id, settings, lines: asked, status: scan.before }).then((x) => saved(x.unsaved), (err) => saved(reasonOf(err)));
  const found = new Map<string, GameResult>();
  await mapLimit(ready, AT_ONCE, (game) => doing(`${game.title}: reading statistics, markets and order books`, 0.75 / ready.length, async () => {
    const { league, game_id } = game;
    try {
      const { result, skipped, unsaved } = await call("game", { scan: id, league, game_id, settings, overrides: lineup });
      saved(unsaved);
      // What was noticed about the line itself ("You wrote it the other way round") comes before what the scan noticed.
      if (result) found.set(game_id, { ...result, game: { ...result.game, notes: [...new Set([...game.notes, ...result.game.notes])] } });
      else set({ lines: scan.lines.map((r) => (r.status === "ready" && r.games[0].game_id === game_id ? { ...r, status: "skipped", reason: skipped } : r)) });
    } catch (err) {
      set({ failed: { ...scan.failed, [game_id]: reasonOf(err) } });
    }
    const games = ready.flatMap((g) => found.get(g.game_id) ?? []);
    set({ games, dropped: games.flatMap((g) => g.dropped) });
  }));
  set({ share: 0.75 });
  await Promise.all([start, lineups(), settings.search_parlays && scan.games.some((g) => g.markets.length) ? doing("Looking for parlays", 0.15, parlays) : null]);
  set({ busy: [], share: 1, done: true });
  return scan;

  /** Try each doubtful player in and out, for the bets on show. */
  async function lineups(): Promise<void> {
    const { singles, leads, near } = shown(scan.games), bets = [...singles, ...leads, ...near.slice(0, NEAR_WHATIFS)];
    const jobs = scan.games.flatMap((g) => {
      const picks = bets.filter((x) => x.game === g).map((x) => x.pick), doubts = [...g.uncertain, ...g.unlisted].sort((a, b) => b.role - a.role).slice(0, MAX_DOUBTS);
      return g.replay && picks.length && doubts.length ? [{ game_id: g.game.game_id, title: g.game.title, replay: g.replay, picks, doubts }] : [];
    });
    await mapLimit(jobs, AT_ONCE, ({ game_id, title, replay, picks, doubts }) => doing(`${title}: checking what changes if ${doubts.length === 1 ? doubts[0].name : "a doubtful player"} sits out`, 0.1 / jobs.length, async () => {
      const used_for = "What changes if a player sits out";
      try {
        const rows = picks.map((p) => ({ bet: p.bet, p: p.view.p, modelLow: p.view.modelLow, listing: bestPrice(p).listing, live: bestPrice(p).live }));
        const { scenarios, left } = await call("whatif", { settings, replay, doubts, rows }), now = new Map(picks.map((p, i) => [p, scenarios[i]]));
        set({ games: scan.games.map((g) => (g.game.game_id === game_id ? { ...g, picks: g.picks.map((p) => ({ ...p, scenarios: now.get(p) ?? p.scenarios })) } : g)) });
        if (left.length) missing(`Lineup what-ifs for ${title}`, `Stopped at the time limit before ${left.join(", ")}`, used_for);
      } catch (err) { missing(`Lineup what-ifs for ${title}`, err, used_for); }
    }));
  }

  /** Price the combos Kalshi already lists on these games, then look for combinations nobody is offering. */
  async function parlays(): Promise<void> {
    const { games } = scan, events = gameCodes(games);
    let search: ComboSearch | null = null, matched: Matched[] = [];
    if (events.length) {
      try {
        const got = await call("combos", { settings, events }), ours = matchCombos(got.combos, games);
        [search, matched] = [{ ...got.search, unmodelled: ours.unmodelled }, ours.matched.slice(0, MAX_COMBOS)];
        if (ours.matched.length > MAX_COMBOS) missing("Kalshi combos", `Only the first ${MAX_COMBOS} of ${ours.matched.length} with a live offer were priced`, "Parlays with a live price");
      } catch (err) {
        search = { searched: 0, inGames: 0, withOffer: 0, unmodelled: {}, complete: false, failed: true, error: reasonOf(err), minutes: settings.parlay_lookback_minutes };
      }
    }
    const pool = games.flatMap((g) => g.pool).sort((a, b) => b.edge - a.edge).slice(0, POOL), inUse = new Set([...matched.flatMap((x) => x.legs), ...pool].map((x) => x.bet.prop.game_id));
    const replays = games.flatMap((g) => (g.replay && inUse.has(g.game.game_id) ? [{ ...g.replay, benchmarks: [] }] : []));       // joint chances don't use sportsbook odds
    try {
      const { quoted, ideas, status, unsaved, ...got } = await call("parlays", { scan: id, settings, search, combos: matched, pool, replays });
      set({ quoted, ideas, search: got.search, after: [...scan.after, ...status] });
      saved(unsaved);
    } catch (err) {
      set({ search });
      missing("Parlays", err, "Joint chances and ideas");
    }
  }
}

/** When the oldest price behind a buy, a lead or a quoted parlay was read. */
export function oldestPrice(scan: Scan): Time | null {
  const { singles, leads } = shown(scan.games), quotes = [...singles, ...leads].map((x) => bestPrice(x.pick).listing.quote).concat(scan.quoted.map((p) => p.listing?.quote ?? null));
  return quotes.reduce<Time | null>((old, q) => (q && (old === null || q.fetchedAt < old) ? q.fetchedAt : old), null);
}

/**
 * Read live prices again for everything on show and sort it again. Forecasts stay as they were.
 *
 * Once a game has started its picks go, because a forecast made before it says nothing about the price during it.
 */
export async function refreshPrices(call: Call, scan: Scan): Promise<Scan> {
  const on = new Set(scan.games.filter((g) => g.game.start <= now()).map((g) => g.game.game_id)), ahead = (p: ParlayData) => !p.legs.some((x) => on.has(x.game.game_id));
  const { singles, leads, far, near } = shown(scan.games), all = [...singles, ...leads, ...far, ...near], sent = all.filter((x) => !on.has(x.game.game.game_id));
  const got = await call("refresh", {
    settings: scan.settings, quoted: scan.quoted.filter(ahead), picks: sent.map(({ game, pick: { group, bet, text, view, prices, also } }) => ({ title: game.game.title, group, bet, text, view, prices, also })),
  });
  const changes = new Map(sent.map(({ pick }, i) => [pick, got.picks[i]])), byBet = new Map(sent.map(({ pick }, i) => [betKey(pick.bet), got.picks[i]])), gone = all.filter((x) => on.has(x.game.game.game_id) && x.pick.group !== "near");
  /** The same contract in the comparison of venues, at its new price. */
  const repriced = (m: MarketRow): MarketRow => {
    const now = byBet.get(betKey(m.bet));
    if (!now) return m;
    const b = now.prices[now.best], prices = m.prices.map((x, i) => { const { listing: { quote }, evaluation: ev } = now.prices[i]; return { ...x, bid: quote?.bid ?? null, ask: quote?.asks[0]?.[0] ?? null, average: ev.avgPrice, allIn: ev.allIn }; });
    return { ...m, prices, best: now.best, buyUpTo: b.evaluation.maxBuy, verdict: verdictOf(b, now.backing) };
  };
  return {
    ...scan, quoted: got.quoted, ideas: scan.ideas.filter(ahead), refreshed: got.status, dropped: [...scan.dropped, ...got.dropped, ...gone.map(({ game, pick }) => `${pick.text} (${game.game.title}): the game has started`)],
    games: scan.games.map((g) => ({ ...g, markets: g.markets.map(repriced), picks: g.picks.flatMap((p) => { const { group, ...rest } = changes.get(p) ?? { group: null }; return group ? [{ ...p, ...rest, group }] : []; }) })),
  };
}

/** Grade finished games a batch at a time, until none are left or nothing moves. */
export async function gradeAll(call: Call): Promise<{ settled: number; open: number; failed: number; graded: number; left: number }> {
  const out = { settled: 0, open: 0, failed: 0, graded: 0, left: 0 };
  for (let after: number | null = 0; after !== null;) {
    const got: Output<"settle"> = await call("settle", { after });
    for (const k of ["settled", "open", "failed"] as const) out[k] += got[k];
    after = got.next;
  }
  for (let before = Infinity; ;) {
    const { graded, left } = await call("grade", {});
    [out.graded, out.left] = [out.graded + graded, left];
    if (!left || left >= before) return out;
    before = left;
  }
}
