/** Turn one scanned game into what the page shows. */
import { prop as makeProp, terms, type Prop } from "./contracts";
import * as explain from "./explain";
import { gameTitle } from "./feeds/base";
import { commas, fixed } from "./format";
import { recent } from "./log";
import { family, summarize, type PlayerInfo } from "./models/common";
import { mean, quantile } from "./numeric";
import { legGame, legListing, packPrice, packView, topOfBook } from "./pack";
import { ideaPool } from "./parlays";
import { verdictOf, type GameResult, type Leg, type MarketRow, type Outlook, type PickData, type PlayerCard, type PlayerStat } from "./results";
import { before, tooFar, type Case, type Forecasted, type GameScan } from "./scan";
import type { Settings } from "./settings";
import { best, edge, type BetView, type Forecaster } from "./value";

/** The highest line the page lets you check. */
export const MAX_LINE = 600;
/** Vercel refuses answers over 4.5 MB. A busy game has about 1,900 rows and 2 MB, so this only ever trims an extreme one. */
const MAX_ROWS = 4500;
const digits = (x: number, n: number): number => Math.round(x * 10 ** n) / 10 ** n;
const pct = (x: number): string => `${fixed(100 * x, 0)}%`;

export function present(g: GameScan, settings: Settings): GameResult {
  const { extra: _, ...game } = g.game, f = g.found, info = legGame(g.game);
  const out: GameResult = {
    game: { ...game, title: gameTitle(g.game) }, status: g.status, error: g.error, listed: g.listed, links: g.links, unsupported: g.unsupported, weather: g.weather, names: g.names, markets: [], pages: [], picks: [],
    dropped: [], pool: [], uncertain: [], unlisted: [], roster: [], outlook: null, players: [], head: null, bookLines: [], bookNotes: [], replay: null,
  };
  if (!f) return out;
  const pages = new Map<string, number>(), page = (url: string) => { if (!pages.has(url)) pages.set(url, pages.size); return pages.get(url)!; };
  const kept = mostEven(f.views), left = f.views.length - kept.length;
  if (left) out.game.notes = [...out.game.notes, `The ${commas(left)} most one-sided lines are left out of the comparison to keep the page light`];
  return {
    ...out, dropped: f.dropped, uncertain: f.uncertain, unlisted: f.unlisted, head: f.head, bookNotes: f.benchNotes, bookLines: f.benchmarks.slice(0, 4).map((b) => ({ line: b.line, prob: b.prob })),
    markets: kept.map((v) => marketRow(v, f.backed.get(v) ?? "", page)), pages: [...pages.keys()], picks: f.cases.map(pick), pool: ideaPool(f.views.flatMap((v) => leg(v, info, settings))),
    roster: [f.ctx.home, f.ctx.away].flatMap((side) => side.players.map((r) => ({ id: r.id, name: r.name, team: side.code }))), outlook: outlook(g, f, settings), players: players(g, f),
    replay: { game: info, context: f.ctx, benchmarks: f.benchmarks },
  };
}

function pick({ view: v, ...rest }: Case): PickData {
  return { ...rest, bet: v.view.bet, text: v.text, view: packView(v.view), prices: v.prices.map(packPrice), best: v.prices.indexOf(best(v)!), scenarios: [] };
}

/** A single that could go into a parlay: its price is live and worth paying, and it isn't suspiciously cheap. */
function leg(v: BetView, game: Leg["game"], settings: Settings): Leg[] {
  const b = best(v);
  if (!b?.live || edge(v) < 0 || tooFar(v.view.p, b.evaluation.breakEven, settings)) return [];
  return [{ game, bet: v.view.bet, text: v.text, p: v.view.p, listing: legListing(b.listing), cost: b.evaluation.allIn, edge: edge(v) }];
}

function mostEven(views: readonly BetView[]): readonly BetView[] {
  if (views.length <= MAX_ROWS) return views;
  const gaps = views.map((v) => Math.abs(v.view.p - 0.5)), limit = [...gaps].sort((a, b) => a - b)[MAX_ROWS - 1];
  return views.filter((_, i) => gaps[i] <= limit).slice(0, MAX_ROWS);
}

function marketRow(v: BetView, backing: string, page: (url: string) => number): MarketRow {
  const b = best(v)!, { p, low, high } = v.view;
  return {
    bet: v.view.bet, text: v.text, p: digits(p, 6), low: digits(low, 6), high: digits(high, 6), best: v.prices.indexOf(b), buyUpTo: b.evaluation.maxBuy,
    prices: v.prices.map(({ listing: x, evaluation: e }) => ({ venue: x.venue, market_id: x.market_id, side: x.side, page: page(x.url), ...topOfBook(x), average: e.avgPrice, allIn: e.allIn })),
    verdict: verdictOf(b, backing),
  };
}

// -- the game forecast --------------------------------------------------------------------------
function outlook(g: GameScan, f: Forecasted, settings: Settings): Outlook {
  const { game } = g, { sim } = f.forecaster, win = f.forecaster.view({ prop: makeProp(game.league, game.game_id, "winner", 1), yes: true, terms: terms({ tie: game.league === "NFL" ? "half" : "n/a" }) });
  const home = mean(sim.home), away = mean(sim.away);
  return {
    season: f.ctx.season, home, away, total: home + away, win: { p: win.p, low: win.modelLow, high: win.high }, drivers: explain.drivers(game, f.ctx, g.weather),
    form: [game.home, game.away].flatMap((t) => explain.teamForm(f.model, t.code, before(g), f.ctx.season)), version: f.model.version, seed: settings.seed, inputs: f.inputs,
  };
}

// -- players ------------------------------------------------------------------------------------
function players(g: GameScan, f: Forecasted): PlayerCard[] {
  const { sim } = f.forecaster, size = (i: PlayerInfo) => i.features.minutes ?? 100 * (i.features.snap_share ?? 0);
  return [...sim.info.values()].sort((a, b) => (a.team < b.team ? -1 : a.team > b.team ? 1 : size(b) - size(a)))
    .map((info) => ({ id: info.id, name: info.name, team: info.team, status: info.status, play: info.play, opportunity: opportunity(info, sim.league), ...statistics(g, f, info.id) }));
}

/** Every stat the model projects for a player, with the past games behind them. */
function statistics(g: GameScan, f: Forecasted, id: string): Pick<PlayerCard, "stats" | "games"> {
  const { sim } = f.forecaster, { season } = f.ctx, names = Object.keys(sim.players.get(id)!), logs = names.map((stat) => new Map(recent(explain.playerLog(f.model, id, stat, before(g)), season).map((r) => [r.ts, r])));
  const rows = new Map<number, explain.PastGame>();      // the same game turns up under every stat, each with its own opportunity columns
  for (const log of logs) for (const [ts, r] of log) rows.set(ts, { ...r, role: { ...rows.get(ts)?.role, ...r.role } });
  const past = [...rows.values()].sort((a, b) => a.ts - b.ts), columns = [...new Set(past.flatMap((r) => Object.keys(r.role)))];
  return {
    stats: names.map((stat, i) => {
      const prop = makeProp(g.game.league, g.game.game_id, "player", 1, id, stat), x = explain.values(sim, prop), [low, high] = quantile(x, [0.1, 0.9]);
      return { stat, mean: mean(x), low, high, chances: chances(f.forecaster, prop), values: past.map((r) => logs[i].get(r.ts)?.value ?? null), role: explain.roleColumns(prop) };
    }),
    games: {
      ts: past.map((r) => r.ts), season: past.map((r) => r.season), opp: past.map((r) => r.opp), home: past.map((r) => r.home),
      role: Object.fromEntries(columns.map((c) => [c, past.map((r) => (Number.isFinite(r.role[c]) ? digits(r.role[c], 6) : null))])),
    },
  };
}

/** The forecast for every line from 1 up to one nobody reaches, so the page can answer "this many or more" at once. */
function chances({ sim, calib, settings }: Forecaster, prop: Prop): PlayerStat["chances"] {
  const mask = sim.mask(prop), value = sim.value(prop), fam = family(prop.league, prop), { sims } = sim, on: number[] = [];
  let top = 0;
  for (let d = 0; d < sim.draws; d++) {
    if (!mask[d]) continue;
    on.push(d);
    for (let i = d * sims; i < (d + 1) * sims; i++) top = Math.max(top, value(i));
  }
  top = Math.min(top + 1, MAX_LINE);
  const reached = new Float64Array((top + 1) * on.length);          // [k, draw] -> share of that draw's games at k or more
  on.forEach((d, j) => {
    for (let i = d * sims; i < (d + 1) * sims; i++) { const v = value(i); if (v > 0) reached[Math.min(v, top) * on.length + j]++; }
    for (let k = top - 1; k > 0; k--) reached[k * on.length + j] += reached[(k + 1) * on.length + j];
  });
  for (let i = 0; i < reached.length; i++) reached[i] /= sims;
  return Array.from({ length: top }, (_, i) => {
    const c = summarize(reached.subarray((i + 1) * on.length, (i + 2) * on.length), sims, fam, calib, settings.range_z);
    return [digits(c.p, 5), digits(c.low, 5), digits(c.high, 5)];
  });
}

/** What the player is expected to be given, before what comes of it. */
function opportunity(info: PlayerInfo, league: string): string {
  const f = info.features;
  if (league === "NBA") {
    return [`${fixed(f.minutes, 0)} minutes (${fixed(f.recent_minutes, 0)} recently)`, `${fixed(f.shots_per_36, 1)} shots per 36 minutes`, `${pct(f.share_of_points)} of the team's points`,
      `${fixed(f.points_per_shot, 2)} points per shot`].join("; ");
  }
  const out = [`${pct(f.snap_share)} of snaps`], runs = `${pct(f.carry_share)} of ${fixed(f.team_carries, 0)} projected runs`;
  if (info.position === "QB") return [...out, `${fixed(f.team_attempts, 0)} projected pass attempts`, runs].join("; ");
  if (f.est_routes >= 3) out.push(`about ${fixed(f.est_routes, 0)} routes (estimated, because routes are not published during the season)`);
  out.push(`${pct(f.target_share)} of ${fixed(f.team_attempts, 0)} projected passes thrown to ${info.name.split(/\s+/).at(-1)}`);
  if (f.carry_share >= 0.01) out.push(runs);
  out.push(`this opponent allows ${fixed(100 * Math.abs(f.opp_rec_factor - 1), 0)}% ${f.opp_rec_factor >= 1 ? "more" : "fewer"} yards per target than average to the position`);
  return out.join("; ");
}
