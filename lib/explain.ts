/** The evidence behind a forecast: game logs, recent form, head-to-head history, and what could go wrong. */
import { STATS, type Bet, type League, type Prop } from "./contracts";
import type { Game } from "./feeds/base";
import type { Weather } from "./feeds/weather";
import { fixed, general, round, signed, signedGeneral } from "./format";
import type { Sim } from "./models/common";
import type { NbaContext, NbaModel } from "./models/nba";
import type { NflContext, NflModel } from "./models/nfl";
import { average } from "./log";
import { mean, variance } from "./numeric";
import { midPrice } from "./pricing";
import type { Doubt, HeadToHead, LogRow, Meeting, TeamForm, Window } from "./results";
import type { Time } from "./time";
import { shortDay } from "./time";
import type { Price, View } from "./value";

export type Model = NflModel | NbaModel;
export type Context = NflContext | NbaContext;
export const isNfl = (model: Model): model is NflModel => "byTeamPlayers" in model;

const NFL_STAT = {
  receiving_yards: ["receiving_yards"], receptions: ["receptions"], rushing_yards: ["rushing_yards"], passing_yards: ["passing_yards"], passing_tds: ["passing_tds"],
  pass_attempts: ["attempts"], completions: ["completions"], rush_attempts: ["carries"], interceptions: ["passing_interceptions"], scrimmage_yards: ["rushing_yards", "receiving_yards"],
  touchdowns: ["rushing_tds", "receiving_tds", "special_teams_tds", "def_tds", "fumble_recovery_tds"],
} as const;
const PASSING = new Set(["passing_yards", "passing_tds", "completions", "pass_attempts", "interceptions"]);
/** Opportunity first: what a player was given, before what came of it. */
const ROLE: Record<League, Record<string, string[]>> = {
  NFL: {
    receiving_yards: ["Snaps", "Targets", "Target share"], receptions: ["Snaps", "Targets", "Target share"], rushing_yards: ["Snaps", "Carries", "Carry share"],
    rush_attempts: ["Snaps", "Carry share"], passing_yards: ["Pass attempts"], passing_tds: ["Pass attempts"], completions: ["Pass attempts"], pass_attempts: [],
    interceptions: ["Pass attempts"], scrimmage_yards: ["Snaps", "Carries", "Targets"], touchdowns: ["Snaps", "Carries", "Targets"],
  },
  NBA: {
    points: ["Minutes", "Shots", "Free throws"], threes: ["Minutes", "Three-point tries"], rebounds: ["Minutes"], assists: ["Minutes"], pra: ["Minutes", "Shots"],
    double_double: ["Minutes"], triple_double: ["Minutes"],
  },
};
const COACH_NOTE = "NBA coaching changes are not checked: no reliable free source was found";

/** A past game before anyone has asked what line it had to clear. */
export type PastGame = Omit<LogRow, "won">;

export const roleColumns = (prop: Pick<Prop, "kind" | "league" | "stat">): string[] => (prop.kind === "player" ? ROLE[prop.league][prop.stat] ?? [] : []);

/** Past games, oldest first, with opportunity columns and the stat itself in `value`. */
export function playerLog(model: Model, id: string, stat: string, before: Time): PastGame[] {
  const role = ROLE[isNfl(model) ? "NFL" : "NBA"][stat] ?? [], keep = (all: Record<string, number>) => Object.fromEntries(role.map((c) => [c, all[c]]));
  if (isNfl(model)) {
    const columns = NFL_STAT[stat as keyof typeof NFL_STAT];
    return (model.byPlayer.get(id) ?? []).filter((r) => r.ts < before && (!PASSING.has(stat) || r.attempts > 0)).map((r) => {
      const t = model.teamGame(r.game_id, r.team);
      return {
        ts: r.ts, season: r.season, opp: t?.opp ?? "", home: (t?.h ?? 0) > 0, value: columns.reduce((n, c) => n + r[c], 0),
        role: keep({
          Snaps: r.snap, Targets: r.targets, Carries: r.carries, "Pass attempts": r.attempts, "Target share": r.targets / Math.max(r.team_targets ?? 0, 1),
          "Carry share": r.carries / Math.max(r.team_carries ?? 0, 1),
        }),
      };
    });
  }
  return (model.byPlayer.get(id) ?? []).filter((r) => r.ts < before).map((r) => ({
    ts: r.ts, season: r.season, opp: r.opp, home: r.home, value: r[stat as "points"],
    role: keep({ Minutes: r.minutes, Shots: r.field_goals_attempted, "Free throws": r.free_throws_attempted, "Three-point tries": r.three_point_field_goals_attempted }),
  }));
}

interface Result {
  ts: Time;
  season: number;
  opp: string;
  home: boolean;
  pts: number;
  margin: number;
  total: number;
  oppPts: number;
}

/** Past results for a team from its own side. */
function teamLog(model: Model, code: string, before: Time): Result[] {
  const rows = isNfl(model) ? model.tg.map((t) => ({ ...t, home: t.h > 0 })) : model.tg;
  return rows.filter((t) => t.team === code && t.ts < before)
    .map((t) => ({ ts: t.ts, season: t.season, opp: t.opp, home: t.home, pts: t.pts, oppPts: t.opp_pts, margin: t.pts - t.opp_pts, total: t.pts + t.opp_pts }));
}

/** The most relevant past games for a bet, and whether this side would have won each. */
export function propLog(model: Model, prop: Prop, home: string, away: string, yes: boolean, before: Time): { log: LogRow[]; whose: string } {
  let past: PastGame[], whose = "";
  if (prop.kind === "player") past = playerLog(model, prop.subject, prop.stat, before);
  else {
    // For spreads and winners follow the team being backed; for totals follow the home team.
    whose = prop.kind === "team_total" ? prop.subject : yes || prop.kind === "total" ? home : away;
    past = teamLog(model, whose, before)
      .map((t) => ({ ts: t.ts, season: t.season, opp: t.opp, home: t.home, value: prop.kind === "team_total" ? t.pts : prop.kind === "total" ? t.total : t.margin, role: {} }));
  }
  return { log: past.map((g) => ({ ...g, won: cleared(prop, yes, g.value) })), whose };
}

/** Whether this side of a line would have won. Spreads and winners are read from the backed team's own side. */
function cleared(prop: Prop, yes: boolean, value: number): boolean {
  if (prop.kind === "winner") return value >= 1;
  if (prop.kind === "margin") return value >= (yes ? prop.threshold : 1 - prop.threshold);
  return value >= prop.threshold === yes;
}

// -- head to head -------------------------------------------------------------------------------
/** Past meetings, and how much of what is on the field tonight was involved. */
export function headToHead(model: Model, game: Game, ctx: Context, before: Time): HeadToHead {
  const h = game.home.code, a = game.away.code, rows: Meeting[] = [];
  let same = "";
  if (isNfl(model)) {
    const meets = (x: string, y: string) => (x === h && y === a) || (x === a && y === h);
    const past = model.data.games.filter((g) => g.home_score !== null && g.kickoff !== null && g.season >= ctx.season - 3 && g.kickoff < before && meets(g.home_team, g.away_team)).sort((x, y) => x.kickoff! - y.kickoff!);
    const now = { qb: { [h]: (ctx as NflContext).home.qb_id, [a]: (ctx as NflContext).away.qb_id }, coach: { [h]: game.extra.home_coach, [a]: game.extra.away_coach } };
    let qbs = 0, coaches = 0;
    for (const g of past) {
      const qb = { [g.home_team]: [g.home_qb_id, g.home_qb_name], [g.away_team]: [g.away_qb_id, g.away_qb_name] }, coach = { [g.home_team]: g.home_coach, [g.away_team]: g.away_coach };
      if ([h, a].every((t) => qb[t][0] === now.qb[t])) qbs++;
      if ([h, a].every((t) => coach[t] && coach[t] === now.coach[t])) coaches++;
      rows.push({
        ts: g.kickoff!, home: g.home_team, away: g.away_team, hs: g.home_score!, as: g.away_score!, quarterbacks: `${qb[a][1] ?? "unknown"} / ${qb[h][1] ?? "unknown"}`,
        coaches: `${coach[a] ?? "unknown"} / ${coach[h] ?? "unknown"}`,
      });
    }
    const n = rows.length;
    same = `Both of today's quarterbacks started ${qbs} of ${n}; both of today's head coaches were there for ${coaches} of ${n}`;
  } else {
    const sides = [(ctx as NbaContext).home, (ctx as NbaContext).away], tonight = sides.flatMap((s) => s.players.flatMap((r, i) => (r.play > 0 ? [{ id: r.id, minutes: s.minutes[i] }] : [])));
    const all = Math.max(tonight.reduce((n, r) => n + r.minutes, 0), 1), meets = (x: string, y: string) => (x === h && y === a) || (x === a && y === h);
    for (const g of model.g) {
      if (g.season < ctx.season - 2 || g.ts >= before || !meets(g.home, g.away)) continue;
      const who = new Set(model.pg.flatMap((r) => (r.game_id === g.game_id ? [r.player_id] : [])));
      rows.push({ ts: g.ts, home: g.home, away: g.away, hs: g.hs, as: g.as, overlap: tonight.reduce((n, r) => (who.has(r.id) ? n + r.minutes : n), 0) / all });
    }
    same = `Players projected for ${fixed(100 * mean(rows.map((r) => r.overlap!)), 0)}% of tonight's minutes took part in them on average. ${COACH_NOTE}`;
  }
  if (!rows.length) return { rows, summary: "No meetings in the seasons on file", same: "" };
  const wins = rows.filter((r) => r.hs !== r.as && r.hs > r.as === (r.home === h)).length;
  return { rows, same, summary: `${rows.length} meeting${rows.length === 1 ? "" : "s"} on file. ${game.home.nickname} won ${wins}. Too few games to lean on, so the forecast does not use this` };
}

// -- one line each: why, and why not ------------------------------------------------------------
const pct = (x: number): string => `${fixed(100 * x, 0)}%`;

/** The text with the highest score. */
const strongest = (options: [number, string][]): string => options.reduce((a, b) => (b[0] > a[0] || (b[0] === a[0] && b[1] > a[1]) ? b : a))[1];

/** Simulated values for the quantity a bet is about, over games the player takes part in. */
export function values(sim: Sim, prop: Prop): Float64Array {
  const mask = sim.mask(prop), value = sim.value(prop), out: number[] = [];
  for (let d = 0; d < sim.draws; d++) if (mask[d]) for (let i = d * sim.sims; i < (d + 1) * sim.sims; i++) out.push(value(i));
  return Float64Array.from(out);
}

/** The single strongest supporting statistic. */
export function support(view: View, wins: readonly Window[], x: Float64Array, names: Record<string, string>, whose: string, breakEven: number | null): string {
  const { prop, yes } = view.bet, base = breakEven ?? 0.5, options: [number, string][] = [], subject = prop.kind === "player" ? names[prop.subject] ?? "" : names[whose] ?? whose;
  const need = betNeed(view.bet);
  for (const w of wins) {
    const rate = w.cleared / w.games;
    if (w.games < 5 || w.label === "Last season" || rate <= base) continue;
    const z = (rate - base) / Math.sqrt(Math.max(base * (1 - base), 0.02) / w.games), where = w.label === "This season" ? `${w.games} games this season` : `the last ${w.games} games`;
    options.push([z * (w.label === "Last 5 games" ? 0.8 : 1), `${subject} ${need} in ${w.cleared} of ${where} (${pct(rate)}, and the price needs ${pct(base)})`]);
  }
  const middle = mean(x), k = prop.threshold, sd = Math.max(Math.sqrt(variance(x)), 0.5);
  let gap: number, text: string;
  if (prop.kind === "winner") [gap, text] = [(yes ? middle : -middle) / sd, `Projected to win by ${fixed(Math.abs(middle), 1)}`];
  else if (prop.kind === "margin") {
    const own = yes ? middle : -middle, line = yes ? 0.5 - k : k - 0.5;
    [gap, text] = [(own + line) / sd, `${subject} projected to ${own >= 0 ? "win" : "lose"} by ${fixed(Math.abs(own), 1)}, against a line of ${signedGeneral(line)}`];
  } else {
    const unit = prop.kind === "player" ? STATS[prop.stat] ?? "points" : "points";
    [gap, text] = [((middle - (k - 0.5)) / sd) * (yes ? 1 : -1), `Projected ${fixed(middle, 1)} ${unit}, against a line of ${general(k - 0.5)}`];
  }
  if (prop.stat !== "double_double" && prop.stat !== "triple_double" && gap > 0) options.push([gap * 2.2, text]);
  return options.length ? strongest(options) : `The model gives it ${pct(view.p)}, and the price only needs ${pct(base)}`;
}

/** 'had 5 or more receptions', 'lost by 6 or fewer or won'. */
export function betNeed({ prop: p, yes }: Bet): string {
  const k = p.threshold, line = `${yes ? k : k - 1} or ${yes ? "more" : "fewer"}`;
  if (p.kind === "winner") return "won";
  if (p.kind === "margin") {
    const need = yes ? k : 1 - k;
    return need > 1 ? `won by ${need} or more` : need === 1 ? "won" : need < 0 ? `won or lost by ${-need} or fewer` : "won or tied";
  }
  if (p.kind === "total") return `games totaled ${line}`;
  if (p.kind === "team_total") return `scored ${line}`;
  if (p.stat === "double_double" || p.stat === "triple_double") return (yes ? "had a " : "had no ") + STATS[p.stat];
  return !yes && k === 1 ? `had no ${STATS[p.stat]}` : `had ${line} ${STATS[p.stat]}`;
}

/** The single biggest reason this forecast could be wrong. */
export function risk(view: View, price: Price | null, sim: Sim, ctx: Context, calibError: number, gapFlag: number, weather: Weather | null, reportHours: number | null,
  uncertain: readonly Doubt[], wins: readonly Window[]): string {
  const { prop, yes } = view.bet, out: [number, string][] = [], isPlayer = prop.kind === "player", nba = ctx.league === "NBA", info = isPlayer ? sim.info.get(prop.subject)! : null;
  const ten = wins.find((w) => w.label === "Last 10 games" && w.games >= 8), rate = ten ? ten.cleared / ten.games : 0;
  if (ten && view.p - rate >= 0.2) {
    out.push([(view.p - rate) * 7, `${info ? `${info.name} ${betNeed(view.bet)}` : "This happened"} in only ${ten.cleared} of the last ${ten.games} games. The forecast needs a bigger role or a better game than usual`]);
  }
  const middle = price?.listing.quote ? midPrice(price.listing.quote) : null, mid = middle?.toNumber() ?? 0, gap = middle ? view.p - mid : 0;
  const old = nba && reportHours !== null && reportHours >= 10, hours = fixed(reportHours ?? 0, 0);
  if (gap >= 0.15 && old && isPlayer) {
    out.push([1.5 + gap, `The market is ${pct(mid)} and the injury report behind this forecast will be ${hours} hours old at tip. That pattern usually means lineup news, so check tonight's starters first`]);
  } else if (gap >= gapFlag) out.push([0.75 + gap, `The market says ${pct(mid)}, the model says ${pct(view.p)}. A gap that wide often means news or context the model cannot see`]);
  else if (gap > 0.05) out.push([0.45, `The market is at ${pct(mid)}, below the model's ${pct(view.p)}`]);
  if (view.benchmark !== null && view.p - view.benchmark > 0.04) {
    out.push([(view.p - view.benchmark) * 9, `${view.independent ? "Sportsbook lines point to" : "If the score goes the way sportsbooks expect, the chance is"} ${pct(view.benchmark)}, not ${pct(view.p)}`]);
  }
  let mates = uncertain;
  if (info) {
    if (info.status) out.push([1.3, `${info.name}: ${info.status}. Without an appearance the bet is ${view.bet.terms.absent === "loses" && yes ? "lost" : "refunded at the venue's fair price"}`]);
    const n = Math.trunc(info.features.games_this_season ?? 0);
    if (n < 6) out.push([1, `Only ${n} game${n === 1 ? "" : "s"} this season to judge the role by`]);
    mates = uncertain.filter((u) => u.team === info.team && u.id !== prop.subject);
  }
  if (mates.length) out.push([0.9 + 0.3 * mates.length, `${mates.slice(0, 2).map((u) => `${u.name} (${doubt(u)})`).join(" and ")} may not play`]);
  const spread = Math.abs(ctx.margin);
  if (nba && isPlayer && yes && spread >= 11) out.push([0.8 + (spread - 11) / 10, `A projected ${fixed(spread, 0)}-point game: starters may sit the fourth quarter`]);
  if (!nba && isPlayer && yes && spread >= 9.5) out.push([0.7, `A projected ${fixed(spread, 0)}-point game could change how often each team throws`]);
  if (weather && weather.wind >= 15) out.push([0.9, `Wind near ${fixed(weather.wind, 0)} mph at kickoff`]);
  if (calibError >= 0.03) out.push([calibError * 22, `This kind of market has been the model's weakest: past forecasts missed by about ${fixed(100 * calibError, 0)} points`]);
  if (old) out.push([0.6, `The injury report will be ${hours} hours old at tip. Check lineups before buying`]);
  if (isPlayer) out.push([0.5, nba ? "One player's workload can swing on foul trouble, a minor injury or game flow" : "One player's workload can swing on game script or a minor injury"]);
  else out.push([0.4, `One game is mostly luck: even a right forecast loses ${pct(1 - view.p)} of the time`]);
  return strongest(out);
}

/** 'questionable, ankle; props not listed' */
function doubt(u: Pick<Doubt, "status" | "props">): string {
  const text = u.status.replace(/ \(/g, ", ").replace(/\)/g, "").toLowerCase(), props = u.props ? "props " + u.props : "";
  return props && text === "no injury note" ? props : [text, props].filter(Boolean).join("; ");
}

// -- what moved the game forecast ---------------------------------------------------------------
/** Season-long scoring against the last ten and last five games. */
export function teamForm(model: Model, code: string, before: Time, season: number): TeamForm[] {
  const log = teamLog(model, code, before), of = (rows: Result[], k: "pts" | "oppPts" | "margin" | "total") => round(average(rows.map((r) => r[k])), 1);
  return ([["This season", log.filter((r) => r.season === season)], ["Last 10 games", log.slice(-10)], ["Last 5 games", log.slice(-5)]] as [string, Result[]][]).flatMap(([games, rows]) => (rows.length ? [{
    team: code, games, record: `${rows.filter((r) => r.margin > 0).length}-${rows.filter((r) => r.margin < 0).length}`, scored: of(rows, "pts"), allowed: of(rows, "oppPts"), margin: of(rows, "margin"), total: of(rows, "total"),
  }] : []));
}

/** Plain list of what pushed the projected score, biggest inputs first. */
export function drivers(game: Game, ctx: Context, weather: Weather | null): [string, string][] {
  const out: [string, string][] = [], h = game.home.nickname, a = game.away.nickname, hc = game.home.code, ac = game.away.code;
  if (ctx.league === "NFL") {
    const n = ctx.notes, teams = Object.keys(n.rank_off).length;
    out.push(["Opponent-adjusted strength", `${h}: offense ${n.rank_off[hc]} of ${teams}, defense ${n.rank_def[hc]}. ${a}: offense ${n.rank_off[ac]}, defense ${n.rank_def[ac]}`]);
    for (const [q, name] of [[n.qb.home, h], [n.qb.away, a]] as const) {
      out.push([`${name} quarterback`, `${q.name || "Unknown"}, worth ${signed(q.points, 1)} points a game against the quarterback play behind this team's rating${q.swap ? ". " + q.swap : ""}`]);
    }
    out.push(["Home field", n.hfa ? `${signed(n.hfa, 1)} points` : "Neutral site"]);
    if (n.rest) out.push(["Rest", `${n.rest > 0 ? h : a} have ${fixed(Math.abs(n.rest), 0)} more days of rest`]);
    if (weather) {
      const moved = Math.abs(n.weather_points) >= 0.05 ? `${signed(n.weather_points, 1)} points on the total` : "no effect on the total";
      out.push(["Weather", `${fixed(weather.temp, 0)}°F, wind ${fixed(weather.wind, 0)} mph, ${fixed(weather.rain_chance, 0)}% chance of rain (${moved})`]);
    } else if (n.weather_points) out.push(["Roof", `Closed (${signed(n.weather_points, 1)} points on the total)`]);
    for (const [side, name] of [[ctx.home, h], [ctx.away, a]] as const) out.push([`${name} play volume`, `${fixed(side.attempts, 0)} passes and ${fixed(side.carries, 0)} runs projected`]);
  } else {
    const n = ctx.notes;
    out.push(["Pace", `${fixed(n.pace, 1)} possessions projected, league average ${fixed(n.league_pace, 1)}. ${h} rank ${n.pace_rank[hc]} in pace, ${a} rank ${n.pace_rank[ac]}`]);
    out.push(["Home court and rest", `${signed(n.edge, 1)} points for ${h}. Days off: ${h} ${ctx.home.rest}, ${a} ${ctx.away.rest}`]);
    if (n.report_date) out.push(["Injury report", `Dated ${shortDay(n.report_date)}, captured about 11 PM ET the night before`]);
  }
  for (const [side, name] of [[ctx.home, h], [ctx.away, a]] as const) {
    const gone = (side.players as { name: string; play: number; status: string; snap?: number; minutes?: number }[]).filter((r) => r.play === 0 && r.status && (r.snap !== undefined ? r.snap >= 0.3 : r.minutes! >= 15));
    if (gone.length) out.push([`${name} without`, gone.map((r) => `${r.name} (${r.status.split(",")[0].replace(/Out \(/g, "").replace(/\)+$/, "").toLowerCase()})`).join(", ")]);
  }
  return out;
}
