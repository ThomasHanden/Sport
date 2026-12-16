/**
 * The steps of a scan. Each is one short request, so none comes near Vercel's time limit.
 *
 * A step takes plain JSON and gives back plain JSON. The server keeps nothing between them: a later step replays the
 * simulated games from the inputs an earlier one returned. Server only. lib/flow.ts asks for the steps in order.
 */
import * as check from "./checks";
import { flag, list, maybe, number, object, oneOf, record, text, type Check } from "./checks";
import { gameCode, type Matched } from "./combos";
import type { League } from "./contracts";
import type { Store } from "./db";
import { feedStatus, gameTitle, type FeedStatus, type Game, type Listing } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import { commas } from "./format";
import { FetchError, type Source } from "./http";
import { hasStarted, resolveLines, Schedules } from "./matchups";
import type { Calibration } from "./models/common";
import { packParlay } from "./pack";
import { bestOffers, ideas, priceParlay } from "./parlays";
import { present } from "./present";
import { requote, type OnShow } from "./refresh";
import { MAX_COMBOS, MAX_DOUBTS, POOL, type Combo, type ComboSearch, type GameInfo, type GameResult, type Leg, type ParlayData, type ResolvedLine, type Scenario } from "./results";
import { scanGame, type Models } from "./scan";
import type { Settings } from "./settings";
import { now } from "./time";
import { gradeForecasts, readRecord, saveFeeds, saveGame, saveParlays, saveStart, settlePicks, type AskedLine, type TrackRecord } from "./track";
import { Forecaster, simulate } from "./value";
import { whatIf, type Row } from "./whatif";

/** What a step works with. */
export interface Base {
  client: Source;
  calib: Calibration;
  models: Models;
  /** Opens the database. Gives null where there is none. */
  store: () => Promise<Store | null>;
  /** Whether time is nearly up, so the step should return what it has. */
  late: () => boolean;
}

interface Step<In, Out> {
  check: Check<In>;
  run: (base: Base, input: In) => Promise<Out>;
}
const step = <In extends object, Out>(fields: { [K in keyof In]-?: Check<In[K]> }, run: Step<In, Out>["run"]): Step<In, Out> => ({ check: object<In>(fields), run });

const NO_DATABASE = "No database is connected, so scans are not being saved";

/** Save without letting a database problem sink the scan. Gives back why nothing was saved, or nothing. */
async function save({ store: open }: Base, write: (store: Store) => Promise<unknown>): Promise<string> {
  try {
    const store = await open();
    if (!store) return NO_DATABASE;
    await write(store);
    return "";
  } catch (err) {
    console.error("Saving failed:", err);
    return "The database did not accept this scan, so it will be missing from the track record";
  }
}

export const info = ({ extra: _, ...game }: Game): GameInfo => ({ ...game, title: gameTitle(game) });

const resolve = step<{ text: string; settings: Settings }, { lines: ResolvedLine[]; status: FeedStatus[] }>(
  { text: text(20_000), settings: check.settings },
  async ({ client }, { text, settings }) => {
    const { resolved, status } = await resolveLines(client, text, settings);
    return { lines: resolved.map((r) => ({ ...r, games: r.games.map(info) })), status };
  },
);

/** Save what was asked for. */
const start = step<{ scan: string; settings: Settings; lines: AskedLine[]; status: FeedStatus[] }, { unsaved: string }>(
  {
    scan: check.scanId, settings: check.settings, status: list(check.status, 50),
    lines: list(object<AskedLine>({ line: text(2000), status: oneOf("ready", "choose", "skipped"), reason: text(2000), game_key: maybe(text(60)) }), 2000),
  },
  async (base, { scan, settings, lines, status }) => ({ unsaved: await save(base, (store) => saveStart(store, scan, settings, lines, status)) }),
);

interface Scanned {
  result: GameResult | null;
  /** Why there is no result. */
  skipped: string;
  unsaved: string;
}
const game = step<{ scan: string; league: League; game_id: string; settings: Settings; overrides: Record<string, string> }, Scanned>(
  { scan: check.scanId, league: check.league, game_id: check.gameId, settings: check.settings, overrides: record(oneOf("out", "active"), 500) },
  async (base, { scan, league, game_id, settings, overrides }) => {
    // Found again by its id, so nothing about a game is taken on the browser's word.
    const { client, calib, models } = base, found = (await new Schedules(client, settings).load(league)).find((g) => g.game_id === game_id);
    if (!found || found.start <= now()) return { result: null, skipped: found ? hasStarted(found) : "This game is no longer on the schedule", unsaved: "" };
    const g = await scanGame({ client, settings, calib, models }, found, overrides), saving = save(base, (store) => saveGame(store, scan, settings, g));
    return { result: present(g, settings), skipped: "", unsaved: await saving };
  },
);

interface WhatIfs {
  /** For each bet, the players whose status moves it. */
  scenarios: Scenario[][];
  /** Players there was no time for. */
  left: string[];
}
const whatif = step<{ settings: Settings; replay: check.Checked<typeof check.replay>; doubts: check.Checked<typeof check.doubt>[]; rows: Row[] }, WhatIfs>(
  {
    settings: check.settings, replay: check.replay, doubts: list(check.doubt, MAX_DOUBTS),
    rows: list(object<Row>({ bet: check.bet, p: number(0, 1), modelLow: number(0, 1), listing: check.listing, live: flag }), 400),
  },
  async ({ calib, late }, { settings, replay, doubts, rows }) => {
    const out: WhatIfs = { scenarios: rows.map(() => []), left: [] };
    for (const who of doubts) {
      if (late()) out.left.push(who.name);
      else whatIf(replay, who, rows, settings, calib).forEach((x, i) => { if (x) out.scenarios[i].push(x); });
    }
    return out;
  },
);

/** Combos listed lately that have a live offer, all of whose legs are on the given games. */
const combos = step<{ settings: Settings; events: string[] }, { search: ComboSearch; combos: Combo[] }>(
  { settings: check.settings, events: list(text(40, /^\w+$/), 1000) },
  async ({ client }, { settings, events }) => {
    const on = new Set(events), minutes = settings.parlay_lookback_minutes;
    const got = await kalshi.comboListings(client, minutes, settings.parlay_max_pages, (legs) => legs.every((x) => on.has(gameCode(String(x.market_ticker ?? "")))));
    const offered = got.markets.filter((m) => {
      const ask = Number(m.yes_ask_dollars ?? 0);
      return !Number(m.allowed_leg_misses ?? 0) && ask > 0 && ask < 1 && Number(m.yes_ask_size_fp ?? 0) > 0;
    });
    return {
      search: {
        searched: got.seen, inGames: got.markets.length, withOffer: offered.length, unmodelled: {}, complete: got.complete, failed: got.errors > 0, minutes,
        error: got.errors && !got.small ? "The combo list did not load" : "",
      },
      combos: offered.map((m) => ({
        ticker: m.ticker, legs: m.mve_selected_legs.map((x: { market_ticker: string; side: string }) => ({ ticker: x.market_ticker, side: x.side })), ticks: kalshi.priceGrid(m), rules: m.rules_primary ?? "",
      })),
    };
  },
);

/** Kalshi has no documented page address for a combo, so it links to the first leg's game instead. */
const comboListing = ({ ticker, ticks, rules }: Combo, [first]: Leg[], settings: Settings): Listing => ({
  venue: "kalshi", market_id: ticker, side: "yes", bet: first.bet, title: "Combo of these legs", button: "Yes", section: "Combos", url: first.listing?.url ?? "", fees: kalshi.feeModel(settings), ticks,
  quote: null, player: "", team: "", rules,
});

interface Parlays {
  quoted: ParlayData[];
  ideas: ParlayData[];
  search: ComboSearch | null;
  status: FeedStatus[];
  unsaved: string;
}
const parlays = step<{ scan: string; settings: Settings; search: ComboSearch | null; combos: Matched[]; pool: Leg[]; replays: check.Checked<typeof check.replay>[] }, Parlays>(
  {
    scan: check.scanId, settings: check.settings, search: maybe(check.comboSearch), combos: list(object<Matched>({ combo: check.combo, legs: list(check.leg, 3) }), MAX_COMBOS),
    pool: list(check.leg, POOL), replays: list(check.replay, 200),
  },
  async (base, { scan, settings, search, combos, pool, replays }) => {
    const { client, calib, late } = base, listings = combos.map(({ combo, legs }) => comboListing(combo, legs, settings)), status: FeedStatus[] = [];
    try { if (listings.length) await kalshi.refresh(client, listings); } catch (err) {
      if (!(err instanceof FetchError) || !search) throw err;
      search.error = "Combo order books did not load: " + err.reason;
    }
    const offers = search?.error ? [] : combos, bets = [...offers.flatMap((x) => x.legs), ...pool].map((x) => x.bet.prop);
    const games = new Map<string, Forecaster>(), inUse = new Set(bets.map((p) => p.game_id)), people = new Set(bets.map((p) => p.subject)), left: string[] = [];
    for (const { game, context } of replays.filter((r) => inUse.has(r.game.game_id))) {
      if (late()) { left.push(game.title); continue; }
      const sim = simulate(context, settings, calib);
      for (const id of [...sim.players.keys()]) if (!people.has(id)) sim.players.delete(id);          // dozens of full games would not fit in memory
      games.set(game.game_id, new Forecaster(sim, calib, settings));
    }
    const quoted = bestOffers(offers.map(({ legs }, i) => priceParlay(legs, listings[i], games, settings))), made = late() ? [] : ideas(pool, games, settings, quoted);
    if (search) {
      status.push(feedStatus("Kalshi combos", !search.error, search.error || `${commas(search.searched)} recent combos searched, ${search.inGames} on these games, ${search.withOffer} with a live offer${search.failed ? ". Part of the list did not load" : ""}`,
        { fetched_at: now(), used_for: "Parlays with a live price" }));
    }
    if (left.length || late()) status.push(feedStatus("Parlays", false, `Stopped at the time limit${left.length ? ` before ${left.join(", ")}` : ""}`, { used_for: "Joint chances and ideas" }));
    const unsaved = await save(base, async (store) => { await saveFeeds(store, scan, status); await saveParlays(store, scan, settings, quoted, made); });
    return { quoted: quoted.map(packParlay), ideas: made.map(packParlay), search, status, unsaved };
  },
);

const refresh = step<{ settings: Settings; picks: OnShow[]; quoted: ParlayData[] }, Awaited<ReturnType<typeof requote>>>(
  {
    settings: check.settings, quoted: list(check.parlay, MAX_COMBOS),
    picks: list(object<OnShow>({ title: text(200), group: check.group, bet: check.bet, text: text(2000), view: check.view, prices: list(check.price, 20), also: list(text(2000), 200) }), 2000),
  },
  ({ client, calib }, { settings, picks, quoted }) => requote(client, settings, calib, picks, quoted),
);

/** The saved picks and how they turned out. */
const track = step<Record<never, never>, { record: TrackRecord | null; missing: string }>({}, async ({ store: open }) => {
  const store = await open();
  return store ? { record: await readRecord(store), missing: "" } : { record: null, missing: NO_DATABASE };
});

/** Settle a batch of saved picks from the exchanges' results. `next` says where to carry on. */
const settle = step<{ after: number }, Awaited<ReturnType<typeof settlePicks>>>({ after: number(0) }, async ({ client, store: open }, { after }) => {
  const store = await open();
  return store ? settlePicks(store, client, after) : { settled: 0, open: 0, failed: 0, next: null };
});

/** Check saved forecasts against box scores. Ask again while any games are `left`. */
const grade = step<Record<never, never>, Awaited<ReturnType<typeof gradeForecasts>>>({}, async ({ client, models, store: open, late }) => {
  const store = await open();
  return store ? gradeForecasts(store, client, models, late) : { graded: 0, left: 0 };
});

export const STEPS = { resolve, start, game, whatif, combos, parlays, refresh, track, settle, grade };
export type StepName = keyof typeof STEPS;
export type Input<S extends StepName> = check.Checked<(typeof STEPS)[S]["check"]>;
export type Output<S extends StepName> = Awaited<ReturnType<(typeof STEPS)[S]["run"]>>;
/** How the page, the command line and the comparison with Python ask for a step. */
export type Call = <S extends StepName>(name: S, body: Input<S>) => Promise<Output<S>>;

export const isStep = (name: string): name is StepName => Object.hasOwn(STEPS, name);

/** Check what was sent, then do the step. */
export function runStep(base: Base, name: StepName, body: unknown): Promise<object> {
  const { check, run } = STEPS[name] as Step<unknown, object>;
  return run(base, check(body, "body"));
}

/** Ask for steps without a server between. Each message still becomes text and back, as it would on its way to one. */
export const direct = (base: Base): Call => (async (name, body) => JSON.parse(JSON.stringify(await runStep(base, name, JSON.parse(JSON.stringify(body)))))) as Call;
