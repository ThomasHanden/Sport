/**
 * NFL model: simulate the score, then the plays that produced it, then who got them.
 *
 * Order of simulation for every game:
 *   1. Team strength from past scores and EPA (opponent-adjusted, recent games count more), plus the projected
 *      quarterback, home field, rest and weather.
 *   2. Scoring chances become touchdowns and field goals. Level games go to overtime.
 *   3. The simulated score drives how often each team passes and runs.
 *   4. Targets and carries are shared out by projected snaps and usage, then turned into catches and yards. A
 *      quarterback's yards are the sum of the receivers' yards, so those legs move together.
 *
 * Exchange prices and sportsbook lines are never read here.
 */
import type { NflData, NflPlayerRow } from "../feeds/nflverse";
import { average, clip, decay, dot, groupBy, mean, ridge, rint, searchsorted, sortOrder, sum } from "../numeric";
import { Rng } from "../random";
import { DAY, type Time } from "../time";
import { fitTotal, multinomialRows, Sim, type Force, type PlayerInfo } from "./common";

export const VERSION = "nfl-1.1";

// Tuned on 2022-2025. The 2026 season is held out for testing (see backtest.ts).
export const P = {
  half_life: 14, prior_season: 0.5, shrink: 4, points_weight: 0.65, hfa: 1.7, qb_shrink: 150, qb_replacement: -0.1, qb_weight: 0.9, qb_half_life: 30,
  total_shrink: 0.8, rest: 0.12, wind: -0.24, dome: 1.2,
  margin_sd: 3.4, total_sd: 2.9,              // how wrong the projected margin and total tend to be
  chances: 9,                                 // effective scoring chances per team
  usage_half_life: 12, snap_half_life: 2.2, eff_half_life: 16,
  share_conc: 70, carry_conc: 38,             // lower = targets and carries vary more from game to game
  role_noise: 0.18,                           // how uncertain roles are
  lead_power: 1.1, carry_power: 1,            // how much targets and carries tilt to the leaders
  qb_volume: 0.972,                           // starter's share of team passes, net of garbage time
  crowd: 0.35,                                // share of a crowded position group's overlap that costs snaps
  new_role: 0.3,                              // targets per snap lost for each extra full share of snaps
};
export type Params = typeof P;
export type Group = "WR" | "TE" | "RB" | "QB";

const CAP = { WR: 0.97, TE: 0.95, RB: 0.88 } as const;
// League-average usage per offensive snap and efficiency by position (2022-2025 regular seasons).
const TARGET_RATE = { WR: 0.232, TE: 0.16, RB: 0.185, QB: 0.002 };
// What to expect from a player before seeing any usage, as base + slope x snap share: receivers who stay on the field
// also draw more targets per snap. Then how much evidence that expectation is worth, in snap-weighted team targets or
// carries. Fitted on 2023-2025.
const TARGET_PRIOR = { WR: [0.16, 0.1, 30], TE: [0.06, 0.22, 20], RB: [0.15, 0.02, 20], QB: [0.002, 0, 45] } as const;
const CARRY_PRIOR = { WR: [0.012, 0, 45], TE: [0.003, 0, 45], RB: [0.65, 0.1, 3], QB: [0.145, 0, 45] } as const;
const QB_CARRY_RATE = 0.145;
const CATCH = { WR: 0.625, TE: 0.705, RB: 0.775, QB: 0.6 };
const YPR = { WR: 12.7, TE: 10.4, RB: 7.6, QB: 7 };
const YPR_SHAPE = { WR: 1.75, TE: 1.85, RB: 1.25, QB: 1.2 };
const YPC = { WR: 5.6, TE: 3, RB: 4.25, QB: 4.7 };
const REC_TD = { WR: 0.077, TE: 0.085, RB: 0.036, QB: 0.05 };      // touchdowns per catch
const RUSH_TD = { WR: 0.03, TE: 0.06, RB: 0.031, QB: 0.05 };       // touchdowns per carry
const ROUTES = { WR: 0.97, TE: 0.8, RB: 0.6, QB: 0 };              // rough share of pass snaps spent on a route

// Chance a listed player suits up, measured on 2021-2025 (see backtest.ts). The app prefers the table stored with the
// calibration file when there is one.
export const PLAY_RATE: Record<string, number> = {
  Out: 0, Doubtful: 0.04, "Questionable|DNP": 0.35, "Questionable|Limited": 0.72, "Questionable|Full": 0.86, Questionable: 0.7, cleared: 0.96, "": 0.97,
};

export function groupOf(position: string | null | undefined): Group | null {
  const p = (position ?? "").toUpperCase();
  return p === "WR" || p === "TE" || p === "QB" ? p : p === "RB" || p === "FB" || p === "HB" ? "RB" : null;
}

/** One team's game: the result and its own offense. */
export interface TeamGame {
  game_id: string;
  season: number;
  ts: Time;
  team: string;
  opp: string;
  pts: number;
  opp_pts: number;
  /** 0.5 at home, -0.5 away, 0 at a neutral site. */
  h: number;
  epa: number;
  attempts: number;
  carries: number;
  targets: number;
  passing_tds: number;
  rushing_tds: number;
}

/** One player's game, with the share of the team's work it took. */
export interface PlayerGame extends Omit<NflPlayerRow, "position"> {
  ts: Time;
  group: Group;
  /** Share of the offense's snaps. */
  snap: number;
  team_targets: number | null;
  team_carries: number | null;
  team_attempts: number | null;
}

interface Allowed {
  ts: Time;
  season: number;
  targets: number;
  receiving_yards: number;
  carries: number;
  rushing_yards: number;
}

/** Everything the simulation needs to know about one player. */
export interface NflPlayer {
  id: string;
  name: string;
  group: Group;
  snap: number;
  /** Targets and carries for each share of snaps. */
  trate: number;
  crate: number;
  n_t: number;
  n_c: number;
  catch: number;
  n_cr: number;
  ypr: number;
  n_y: number;
  ypc: number;
  n_yc: number;
  rtd: number;
  ctd: number;
  fac_rec: number;
  fac_run: number;
  play: number;
  status: string;
  games: number;
}

/** Everything projected for one offense. */
export interface NflSide {
  code: string;
  opp: string;
  mu: number;
  attempts: number;
  carries: number;
  qb_id: string;
  qb_name: string;
  players: NflPlayer[];
  group_total: Record<"WR" | "TE" | "RB", number>;
  qb_ypa: number;
  qb_factor: number;
  qb_dropbacks: number;
  int_rate: number;
  pass_td_share: number;
}

export interface QbNote {
  id: string;
  name: string;
  points: number;
  dropbacks: number;
  swap: string;
}

/** A projected game. Plain data: the simulation reads nothing else, so a later request can replay the same games. */
export interface NflContext {
  league: "NFL";
  season: number;
  home: NflSide;
  away: NflSide;
  margin: number;
  total: number;
  notes: {
    qb: { home: QbNote; away: QbNote };
    rest: number;
    weather_points: number;
    hfa: number;
    rank_off: Record<string, number>;
    rank_def: Record<string, number>;
  };
}

/** The facts about a scheduled game that the projection reads. */
export interface NflGameRow {
  season: number;
  week: number;
  home_team: string;
  away_team: string;
  kickoff: Time;
  neutral?: boolean;
  home_qb_id?: string | null;
  home_qb_name?: string | null;
  away_qb_id?: string | null;
  away_qb_name?: string | null;
  home_rest?: number | null;
  away_rest?: number | null;
  roof?: string | null;
}

interface Injury {
  status: string;
  practice: "Full" | "Limited" | "DNP" | "";
  injury: string;
  rest: boolean;
  final: boolean;
}

interface Ratings {
  off: Float64Array;
  def: Float64Array;
  mean: number;
  mean_att: number;
  mean_car: number;
  qb: Map<string, number>;
  qb_base: number;
  qb_ypa: Map<string, number>;
  ypa_base: number;
  qb_int: Map<string, number>;
  qb_n: Map<string, number>;
  mix: Map<string, { id: string; w: number }[]>;
}

const bySnaps = (a: { snap: number; id: string }, b: { snap: number; id: string }) => b.snap - a.snap || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export class NflModel {
  readonly version = VERSION;
  readonly p: Params;
  readonly tg: TeamGame[];
  readonly pg: PlayerGame[];
  readonly byPlayer: Map<string, PlayerGame[]>;
  readonly byTeamPlayers: Map<string, PlayerGame[]>;
  readonly teams: string[];
  private readonly playRate: Record<string, number>;
  private readonly ix: Map<string, number>;
  private readonly games: Map<string, TeamGame>;
  private readonly byTeam: Map<string, TeamGame[]>;
  private readonly byOpp: Map<string, TeamGame[]>;
  private readonly allowed: Map<string, Allowed[]>;
  private readonly ratingCache = new Map<string, Ratings>();
  private readonly rosterIndex = new Map<string, Map<string, string>>();
  private readonly rosterWeeks = new Map<number, number>();

  constructor(readonly data: NflData, params: Partial<Params> = {}, playRate: Record<string, number> = {}, readonly marginWeights: Record<string, number> = {}) {
    this.p = { ...P, ...params };
    this.playRate = { ...PLAY_RATE, ...playRate };
    const when = new Map(data.games.map((g) => [g.game_id, g.kickoff]));

    const stats = new Map(data.team.map((t) => [`${t.game_id}|${t.team}`, t]));
    const played = data.games.filter((g) => g.home_score !== null && g.kickoff !== null);
    const side = (home: boolean) => played.flatMap((g): TeamGame[] => {
      const team = home ? g.home_team : g.away_team, t = stats.get(`${g.game_id}|${team}`);
      if (!t) return [];
      return [{
        game_id: g.game_id, season: g.season, ts: g.kickoff!, team, opp: home ? g.away_team : g.home_team, pts: (home ? g.home_score : g.away_score)!,
        opp_pts: (home ? g.away_score : g.home_score)!, h: g.location === "Neutral" ? 0 : home ? 0.5 : -0.5, epa: t.passing_epa + t.rushing_epa,
        attempts: t.attempts, carries: t.carries, targets: t.targets, passing_tds: t.passing_tds, rushing_tds: t.rushing_tds,
      }];
    });
    this.tg = inOrder([...side(true), ...side(false)]);
    this.teams = [...new Set(this.tg.map((t) => t.team))].sort();
    this.ix = new Map(this.teams.map((t, i) => [t, i]));
    this.games = new Map(this.tg.map((t) => [`${t.game_id}|${t.team}`, t]));

    this.pg = this.playerGames(when);
    this.byPlayer = groupBy(this.pg, (r) => r.player_id);
    this.byTeam = groupBy(this.tg, (r) => r.team);
    this.byOpp = groupBy(this.tg, (r) => r.opp);
    this.byTeamPlayers = groupBy(this.pg, (r) => r.team);
    this.allowed = this.allowedTable();

    for (const r of data.roster) {
      if (r.gsis_id) {
        const key = `${r.season}|${r.week}|${r.team}`, got = this.rosterIndex.get(key) ?? new Map<string, string>();
        got.set(r.gsis_id, r.status);
        this.rosterIndex.set(key, got);
      }
      this.rosterWeeks.set(r.season, Math.max(this.rosterWeeks.get(r.season) ?? 0, r.week));
    }
  }

  // -- past games ------------------------------------------------------------------------------
  /** One team's side of one game. */
  teamGame(gameId: string, team: string): TeamGame | undefined {
    return this.games.get(`${gameId}|${team}`);
  }

  /** Box scores joined to snap counts, oldest first. */
  private playerGames(when: Map<string, Time | null>): PlayerGame[] {
    type Draft = Omit<PlayerGame, "snap" | "ts" | "group" | "team_targets" | "team_carries" | "team_attempts"> & { group: Group | null; pct: number | null };
    const rows = new Map<string, Draft>(), key = (r: { player_id: string; game_id: string }) => `${r.player_id}|${r.game_id}`;
    for (const { position, ...r } of this.data.player) if (when.get(r.game_id) != null) rows.set(key(r), { ...r, group: groupOf(position), pct: null });
    const seen = new Set<string>();
    for (const s of this.data.snaps) {
      const k = key(s), have = rows.get(k);
      if (seen.has(k)) continue;
      seen.add(k);
      if (have) have.pct = s.offense_pct;
      else {
        // On the field but no box-score line: a real zero, not a missing game.
        rows.set(k, {
          player_id: s.player_id, player_display_name: s.player, season: s.season, week: s.week, game_id: s.game_id, team: s.team, group: groupOf(s.position), pct: s.offense_pct,
          completions: 0, attempts: 0, passing_yards: 0, passing_tds: 0, passing_interceptions: 0, sacks_suffered: 0, passing_epa: 0, carries: 0, rushing_yards: 0,
          rushing_tds: 0, receptions: 0, targets: 0, receiving_yards: 0, receiving_tds: 0, special_teams_tds: 0, def_tds: 0, fumble_recovery_tds: 0,
        });
      }
    }
    const out: PlayerGame[] = [];
    for (const [, { pct, group, ...r }] of [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const ts = when.get(r.game_id);
      if (!group || ts == null) continue;
      const t = this.teamGame(r.game_id, r.team);
      // Snap counts lag a day behind box scores. Estimate the missing ones from usage.
      const guess = group === "QB" ? (r.attempts >= 10 ? 0.97 : 0.1) : group === "RB" ? Math.min((r.targets + r.carries) / 32, 0.85)
        : t ? Math.min(r.targets / Math.max(t.targets, 1) / TARGET_RATE[group], 0.9) : 0;
      const snap = pct ?? guess;
      if (snap > 0 || r.targets > 0 || r.carries > 0 || r.attempts > 0) {
        out.push({ ...r, group, ts, snap, team_targets: t?.targets ?? null, team_carries: t?.carries ?? null, team_attempts: t?.attempts ?? null });
      }
    }
    return inOrder(out);
  }

  /** What each defense gave up to each position, game by game. */
  private allowedTable(): Map<string, Allowed[]> {
    const games = new Map<string, Allowed & { to: string }>();
    for (const r of this.pg) {
      const opp = this.teamGame(r.game_id, r.team)?.opp;
      if (!opp) continue;
      const to = `${opp}|${r.group}`, key = `${to}|${r.game_id}`;
      const got = games.get(key) ?? { to, ts: r.ts, season: r.season, targets: 0, receiving_yards: 0, carries: 0, rushing_yards: 0 };
      got.targets += r.targets; got.receiving_yards += r.receiving_yards; got.carries += r.carries; got.rushing_yards += r.rushing_yards;
      games.set(key, got);
    }
    return groupBy([...games.values()].sort((a, b) => a.ts - b.ts), (g) => g.to);
  }

  // -- as-of inputs ----------------------------------------------------------------------------
  /** Weeks since a game, and how much its season counts. */
  private age(r: { ts: Time; season: number }, at: Time, season: number): [number, number] {
    const weeks = (at - r.ts) / (7 * DAY), back = season - r.season;
    // The offseason should not count as 30 weeks of ageing; the prior-season factor handles it.
    return back > 0 ? [Math.max(weeks - 30 * back, 0.5), this.p.prior_season ** back] : [weeks, 1];
  }

  ratings(at: Time, season: number): Ratings {
    const key = `${at}|${season}`, have = this.ratingCache.get(key);
    if (have) return have;
    const p = this.p, n = this.teams.length;
    const t = this.tg.filter((r) => r.ts < at && r.season >= season - 2);
    const w = t.map((r) => { const [age, carry] = this.age(r, at, season); return decay(age, p.half_life) * carry; });
    const league = average(t.map((r) => r.pts), w), epa = average(t.map((r) => r.epa), w);
    const y = t.map((r) => p.points_weight * r.pts + (1 - p.points_weight) * (league + (r.epa - epa)) - p.hfa * r.h);
    const penalty = new Float64Array(2 * n + 1).fill(p.shrink), prior = new Float64Array(2 * n + 1);
    penalty[2 * n] = 1e-6;
    prior[2 * n] = league;
    const b = ridge(t.map((r) => ({ cols: [this.ix.get(r.team)!, n + this.ix.get(r.opp)!, 2 * n], vals: [1, -1, 1] })), y, w, penalty, prior);

    const q = this.pg.filter((r) => r.ts < at && r.group === "QB" && r.season >= season - 3 && r.attempts + r.sacks_suffered > 0).map((r) => {
      const [age, carry] = this.age(r, at, season), db = r.attempts + r.sacks_suffered;
      return { r, db, w: decay(age, p.qb_half_life) * Math.sqrt(carry), mix: decay(age, p.half_life) * carry * db };
    });
    const total = (f: (x: (typeof q)[number]) => number) => sum(q.map((x) => x.w * f(x)));
    const qb_base = total((x) => x.r.passing_epa) / total((x) => x.db) + p.qb_replacement, ypa = total((x) => x.r.passing_yards) / total((x) => x.r.attempts);
    const ypa_base = ypa * 0.94, k = p.qb_shrink;
    const out: Ratings = {
      off: b.slice(0, n), def: b.slice(n, 2 * n), mean: b[2 * n], mean_att: average(t.map((r) => r.attempts), w), mean_car: average(t.map((r) => r.carries), w),
      qb: new Map(), qb_base, qb_ypa: new Map(), ypa_base, qb_int: new Map(), qb_n: new Map(), mix: new Map(),
    };
    for (const [id, xs] of groupBy(q, (x) => x.r.player_id)) {
      const of = (f: (x: (typeof q)[number]) => number) => sum(xs.map((x) => x.w * f(x))), d = of((x) => x.db), a = of((x) => x.r.attempts);
      out.qb.set(id, (of((x) => x.r.passing_epa) + k * qb_base) / (d + k));
      out.qb_ypa.set(id, (of((x) => x.r.passing_yards) + k * ypa * 0.94) / (a + k));
      out.qb_int.set(id, (of((x) => x.r.passing_interceptions) + 300 * 0.022) / (a + 300));
      out.qb_n.set(id, d);
    }
    for (const [team, xs] of groupBy(q, (x) => x.r.team)) out.mix.set(team, xs.map((x) => ({ id: x.r.player_id, w: x.mix })));
    this.ratingCache.set(key, out);
    return out;
  }

  /** The quarterback play a team's rating is built on. */
  private qbMix(R: Ratings, team: string, table: "qb" | "qb_ypa", base: number): number {
    const m = R.mix.get(team);
    if (!m || sum(m.map((x) => x.w)) <= 0) return base;
    return average(m.map((x) => R[table].get(x.id) ?? base), m.map((x) => x.w));
  }

  /** A recency-weighted average of one column, pulled toward `prior` as if it had k games behind it. */
  private smooth(rows: TeamGame[] | undefined, col: "attempts" | "carries" | "passing_tds" | "rushing_tds", at: Time, season: number, prior: number, k: number, halfLife: number): number {
    const f = rows?.filter((r) => r.ts < at && r.season >= season - 1) ?? [];
    if (!f.length) return prior;
    const w = f.map((r) => { const [age, carry] = this.age(r, at, season); return decay(age, halfLife) * carry; });
    return (dot(w, f.map((r) => r[col])) + k * prior) / (sum(w) + k);
  }

  private injuries(season: number, week: number, team: string): Map<string, Injury> {
    const out = new Map<string, Injury>();
    for (const r of this.data.injuries) {
      if (r.season !== season || r.week !== week || r.team !== team) continue;
      const practice = r.practice_status ?? "", injury = r.report_primary_injury ?? r.practice_primary_injury ?? "";
      out.set(r.gsis_id, {
        status: r.report_status && r.report_status !== "Note" ? r.report_status : "",
        practice: practice.startsWith("Full") ? "Full" : practice.startsWith("Limited") ? "Limited" : practice.startsWith("Did Not") ? "DNP" : "",
        injury, rest: injury.toLowerCase().includes("rest"), final: false,
      });
    }
    const final = [...out.values()].some((v) => v.status);     // teams post game statuses together, late in the week
    for (const v of out.values()) v.final = final;
    return out;
  }

  private roster(season: number, week: number, team: string): Map<string, string> | null {
    return this.rosterIndex.get(`${season}|${Math.min(week, this.rosterWeeks.get(season) ?? 0)}|${team}`) ?? null;
  }

  /** Projected quarterback: the listed starter unless ruled out, then the next one who has played. */
  private starter(team: string, id: string, name: string, at: Time, season: number, week: number, overrides: Record<string, string>): { id: string; name: string; swap: string } {
    const report = this.injuries(season, week, team);
    const gone = (q: string) => (overrides[q] ? overrides[q] === "out" : ["Out", "Doubtful"].includes(report.get(q)?.status ?? ""));
    if (id && !gone(id)) return { id, name, swap: "" };
    const roster = this.roster(season, week, team), seen = new Map<string, string>();
    for (const r of this.byTeamPlayers.get(team) ?? []) {
      if (r.ts < at && r.season >= season - 1 && r.group === "QB" && r.attempts >= 5) seen.set(r.player_id, r.player_display_name);
    }
    for (const [q, n] of [...seen].reverse()) {
      if (q !== id && !gone(q) && (!roster || roster.get(q) === "ACT")) return { id: q, name: n, swap: name ? `${name} is out, so ${n} is projected to start` : "" };
    }
    return { id: "", name: "Backup quarterback", swap: `${name || "The starter"} is out and no backup has played: using a replacement-level quarterback` };
  }

  private rateFor(status: string, practice: string): number {
    return this.playRate[`${status}|${practice}`] ?? this.playRate[status] ?? this.playRate[""];
  }

  // -- one offense -----------------------------------------------------------------------------
  private side(team: string, opp: string, mu: number, oppMu: number, qb: { id: string; name: string }, at: Time, season: number, week: number, R: Ratings, overrides: Record<string, string>): NflSide {
    const mine = this.byTeam.get(team), faced = this.byOpp.get(opp), pm = mu - oppMu, total = mu + oppMu, la = R.mean_att, lc = R.mean_car;
    const [ownA, oppA] = [mine, faced].map((f) => this.smooth(f, "attempts", at, season, la, 3, 6));
    const [ownC, oppC] = [mine, faced].map((f) => this.smooth(f, "carries", at, season, lc, 3, 6));
    const injuries = this.injuries(season, week, team), hist = this.byTeamPlayers.get(team);
    const games = [...new Set((mine ?? []).filter((r) => r.ts < at && r.season === season).map((r) => r.ts))].sort((a, b) => a - b);
    let ids = new Set((hist ?? []).filter((r) => r.ts < at && r.season === season).map((r) => r.player_id));
    const roster = this.roster(season, week, team);
    if (roster) {
      ids = new Set([...ids].filter((i) => ["ACT", "INA"].includes(roster.get(i) ?? "ACT")));
      for (const [i, status] of roster) if (status === "ACT" && this.byPlayer.has(i)) ids.add(i);
    } else if (games.length < 3) {
      for (const r of hist ?? []) if (r.ts < at && r.season === season - 1) ids.add(r.player_id);
    }
    if (qb.id) ids.add(qb.id);
    const rows = [...ids].map((i) => this.player(i, opp, at, season, games, injuries.get(i), overrides, qb.id)).filter((r) => r !== null);
    if (qb.id && !rows.some((r) => r.id === qb.id)) {
      rows.push({
        id: qb.id, name: qb.name, group: "QB", snap: 0.97, trate: 0.002, crate: QB_CARRY_RATE, n_t: 0, n_c: 0, catch: 0.6, n_cr: 0, ypr: 7, n_y: 0, ypc: 4, n_yc: 0,
        rtd: 0.05, ctd: 0.04, fac_rec: 1, fac_run: 1, play: 1, status: "", games: 0,
      });
    }
    const passTds = this.smooth(mine, "passing_tds", at, season, 1.437, 6, 12), runTds = this.smooth(mine, "rushing_tds", at, season, 0.91, 6, 12);
    const ypa = R.qb_ypa.get(qb.id) ?? R.ypa_base;
    return {
      code: team, opp, mu,
      attempts: la + 0.93 * (ownA - la) + 0.48 * (oppA - la) + 0.08 * pm + 0.129 * (total - 45),
      carries: lc + 0.756 * (ownC - lc) + 0.494 * (oppC - lc) + 0.047 * pm - 0.055 * (total - 45),
      qb_id: qb.id, qb_name: qb.name,
      players: rows.filter((r) => r.group !== "QB" || r.id === qb.id).sort(bySnaps),
      group_total: this.groupTotals(team, at, season),
      qb_ypa: ypa, qb_factor: (ypa / Math.max(this.qbMix(R, team, "qb_ypa", R.ypa_base), 4)) ** 0.6, qb_dropbacks: R.qb_n.get(qb.id) ?? 0,
      int_rate: R.qb_int.get(qb.id) ?? 0.0255, pass_td_share: passTds / (passTds + runTds),
    };
  }

  /** A team's usual snaps per position group, so an absence is absorbed by the same group first. */
  private groupTotals(team: string, at: Time, season: number): NflSide["group_total"] {
    const out = { WR: 2.62, TE: 1.28, RB: 1.08 }, hist = this.byTeamPlayers.get(team);
    if (!hist) return out;
    const f = hist.filter((r) => r.ts < at && r.season === season);
    for (const g of Object.keys(out) as (keyof typeof out)[]) {
      const byGame = groupBy(f.filter((r) => r.group === g), (r) => r.ts);
      const s = [...byGame].sort(([a], [b]) => a - b).map(([, rows]) => sum(rows.map((r) => r.snap))).filter((x) => x > 0.3).slice(-6);
      const w = s.map((_, i) => decay(s.length - 1 - i, 3));
      out[g] = (dot(w, s) + 1.5 * out[g]) / (sum(w) + 1.5);
    }
    return out;
  }

  private player(id: string, opp: string, at: Time, season: number, games: number[], injury: Injury | undefined, overrides: Record<string, string>, qbId: string): NflPlayer | null {
    const full = this.byPlayer.get(id)?.filter((r) => r.ts < at), f = full?.filter((r) => r.season >= season - 1);
    if (!full || !f?.length) return null;
    const p = this.p, grp = f[f.length - 1].group, cur = f.filter((r) => r.season === season), use = cur.length ? cur : f;
    if (!cur.length && games.length >= 4 && id !== qbId) return null;       // has not played in the first month: no role to project
    const sw = use.map((_, i) => decay(use.length - 1 - i, p.snap_half_life));
    const snap = (dot(sw, use.map((r) => r.snap)) / sum(sw)) * (cur.length ? 1 : 0.85);

    // Chance to take part
    const status = injury?.status ?? "", practice = injury?.practice ?? "";
    let play = this.rateFor(status, practice);
    const missed = games.length && cur.length ? games.slice(-3).filter((g) => g > use[use.length - 1].ts).length : 0;
    if (injury && !status) {
      // On this week's report but given no game status: cleared. Before game statuses are out, go by practice.
      if (injury.final) play = missed < 2 ? this.playRate.cleared : 0.85;
      else play = injury.rest ? this.playRate.cleared : practice === "DNP" ? 0.6 : practice === "Limited" ? 0.85 : 0.94;
    } else if (!status && missed && id !== qbId) {
      play = [0.8, 0.55, 0.3][missed - 1];                                  // sat recently with no injury tag: usually a depth player
    }
    if (id === qbId && status !== "Out" && status !== "Doubtful") play = Math.max(play, 0.97);
    const choice = overrides[id];
    if (choice === "out") play = 0;
    else if (choice === "active") play = 1;
    if (play < 0.15) play = 0;                                              // treated as out: too unlikely to forecast

    // Usage per snap, recent games first, shrunk to the position average
    const ages = f.map((r) => this.age(r, at, season)), uw = ages.map(([age, carry]) => decay(age, p.usage_half_life) * carry);
    const over = (w: number[], g: (r: PlayerGame) => number) => sum(f.map((r, i) => w[i] * g(r)));
    const ts = over(uw, (r) => r.snap * (r.team_targets ?? 31)), cs = over(uw, (r) => r.snap * (r.team_carries ?? 27));
    const [ta, tb, kt] = TARGET_PRIOR[grp], [ca, cb, kc] = CARRY_PRIOR[grp], targets = over(uw, (r) => r.targets), carries = over(uw, (r) => r.carries);
    const trate = (targets + kt * (ta + tb * snap)) / (ts + kt);
    let crate = (carries + kc * (ca + cb * snap)) / (cs + kc);
    if (grp === "QB") {
      // How much a quarterback runs is a lasting habit, so read every season on file, not just recent weeks.
      const hw = full.map((r) => decay((at - r.ts) / (7 * DAY), 60));
      crate = (dot(hw, full.map((r) => r.carries)) + 25 * 0.11) / (sum(full.map((r, i) => hw[i] * r.snap * (r.team_carries ?? 27))) + 25);
    }
    const ew = ages.map(([age, carry]) => decay(age, p.eff_half_life) * Math.sqrt(carry));
    const tg = over(ew, (r) => r.targets), rc = over(ew, (r) => r.receptions), car = over(ew, (r) => r.carries);

    // Opponent: yards allowed per target and per carry to this position, shrunk toward average
    let fac_rec = 1, fac_run = 1;
    const a = this.allowed.get(`${opp}|${grp}`)?.filter((r) => r.ts < at && r.season >= season - 1);
    if (a?.length) {
      const w = a.map((r) => { const [age, carry] = this.age(r, at, season); return decay(age, 10) * carry; }), lg = CATCH[grp] * YPR[grp];
      fac_rec = (dot(w, a.map((r) => r.receiving_yards)) + 140 * lg) / (dot(w, a.map((r) => r.targets)) + 140) / lg;
      fac_run = (dot(w, a.map((r) => r.rushing_yards)) + 260 * YPC[grp]) / (dot(w, a.map((r) => r.carries)) + 260) / YPC[grp];
    }
    let label = "";
    if (injury && (status || practice === "DNP" || practice === "Limited")) {
      label = (status || "No game status") + (injury.injury ? ` (${injury.injury})` : "");
      if (practice) label += `, practice: ${{ DNP: "did not practice", Limited: "limited", Full: "full" }[practice]}`;
    }
    if (choice) label = `Set to ${choice} by you`;
    return {
      id, name: f[f.length - 1].player_display_name, group: grp, snap, trate, crate, n_t: targets, n_c: carries, catch: (rc + 45 * CATCH[grp]) / (tg + 45), n_cr: tg,
      ypr: (over(ew, (r) => r.receiving_yards) + 35 * YPR[grp]) / (rc + 35), n_y: rc, ypc: (over(ew, (r) => r.rushing_yards) + 90 * YPC[grp]) / (car + 90), n_yc: car,
      rtd: (over(ew, (r) => r.receiving_tds) + 70 * REC_TD[grp]) / (rc + 70), ctd: (over(ew, (r) => r.rushing_tds) + 90 * RUSH_TD[grp]) / (car + 90),
      fac_rec, fac_run, play, status: label, games: cur.length,
    };
  }

  // -- public ----------------------------------------------------------------------------------
  /**
   * Projections for one game using only games that kicked off before it. Ages are counted back from kickoff, never from
   * the clock, so the same data always gives the same numbers.
   */
  context(game: NflGameRow, overrides: Record<string, string> = {}, weather: { wind?: number } | null = null): NflContext {
    const p = this.p, { kickoff: at, season, week } = game, R = this.ratings(at, season);
    const h = this.ix.get(game.home_team)!, a = this.ix.get(game.away_team)!, hfa = game.neutral ? 0 : p.hfa / 2;
    const quarterback = (team: string, id?: string | null, name?: string | null): QbNote => {
      const q = this.starter(team, id ?? "", name ?? "", at, season, week, overrides);
      return { ...q, points: p.qb_weight * 35 * ((R.qb.get(q.id) ?? R.qb_base) - this.qbMix(R, team, "qb", R.qb_base)), dropbacks: R.qb_n.get(q.id) ?? 0 };
    };
    const qb = { home: quarterback(game.home_team, game.home_qb_id, game.home_qb_name), away: quarterback(game.away_team, game.away_qb_id, game.away_qb_name) };
    const mh = R.mean + R.off[h] - R.def[a] + hfa + qb.home.points, ma = R.mean + R.off[a] - R.def[h] - hfa + qb.away.points;
    const rest = clip((game.home_rest || 7) - (game.away_rest || 7), -7, 7), margin = mh - ma + p.rest * rest;
    const roof = game.roof ?? "";
    const wx = roof === "dome" || roof === "closed" ? p.dome : weather?.wind !== undefined ? p.wind * Math.max(0, weather.wind - 8) : 0;
    const total = 2 * R.mean + p.total_shrink * (mh + ma - 2 * R.mean) + wx;
    const muH = Math.max((total + margin) / 2, 6), muA = Math.max((total - margin) / 2, 6);
    const home = this.side(game.home_team, game.away_team, muH, muA, qb.home, at, season, week, R, overrides);
    const away = this.side(game.away_team, game.home_team, muA, muH, qb.away, at, season, week, R, overrides);
    return {
      league: "NFL", season, home, away, margin: muH - muA, total: muH + muA,
      notes: { qb, rest, weather_points: wx, hfa: 2 * hfa, rank_off: ranks(R.off, this.teams), rank_def: ranks(R.def, this.teams) },
    };
  }

  simulate(ctx: NflContext, draws: number, sims: number, seed: number, force: Force = {}): Sim {
    return simulateNfl(ctx, draws, sims, seed, force, this.marginWeights, this.p);
  }
}

/** Oldest first. Games that kick off together keep the order the Python version gives them. */
function inOrder<T extends { ts: Time }>(rows: T[]): T[] {
  return Array.from(sortOrder(rows.map((r) => r.ts)), (i) => rows[i]);
}

function ranks(values: Float64Array, teams: string[]): Record<string, number> {
  const order = teams.map((_, i) => i).sort((a, b) => values[b] - values[a]);
  return Object.fromEntries(order.map((i, k) => [teams[i], k + 1]));
}

// -- simulation ---------------------------------------------------------------------------------
/** Play the game draws x sims times. `force` pins named players active (true) or out (false). */
export function simulateNfl(ctx: NflContext, draws: number, sims: number, seed: number, force: Force = {}, marginWeights: Record<string, number> = {}, p: Params = P): Sim {
  const rng = new Rng(seed), N = draws * sims;
  const dm = fill(draws, () => rng.normal(0, p.margin_sd)), dt = fill(draws, () => rng.normal(0, p.total_sd));
  const scoreH = score(rng, sims, dm.map((m, d) => Math.max(ctx.home.mu + (dt[d] + m) / 2, 4)), p.chances);
  const scoreA = score(rng, sims, dm.map((m, d) => Math.max(ctx.away.mu + (dt[d] - m) / 2, 4)), p.chances);
  overtime(rng, scoreH, scoreA);
  const pick = keyNumbers(rng, scoreH.pts, scoreA.pts, draws, sims, marginWeights);
  const take = (x: Int32Array) => (pick ? Int32Array.from(pick, (i) => x[i]) : x);
  const home = take(scoreH.pts), away = take(scoreA.pts), tdH = take(scoreH.td), tdA = take(scoreA.td);
  const players = new Map<string, Record<string, Int16Array>>(), info = new Map<string, PlayerInfo>(), active = new Map<string, Uint8Array>();
  offense(rng, ctx.home, home, away, tdH, ctx.away.mu, draws, sims, force, p, { players, info, active });
  offense(rng, ctx.away, away, home, tdA, ctx.home.mu, draws, sims, force, p, { players, info, active });
  return new Sim("NFL", draws, sims, home, away, players, info, active, { home: ctx.home.code, away: ctx.away.code, seed, version: VERSION });
}

const fill = (n: number, f: (i: number) => number): Float64Array => {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = f(i);
  return out;
};

interface Score {
  pts: Int32Array;
  td: Int32Array;
}

/** Points and touchdowns in every simulated game, for one team whose expected points vary by draw. */
export function score(rng: Rng, sims: number, mu: Float64Array, n: number): Score {
  const N = mu.length * sims, td = new Int32Array(N), pts = new Int32Array(N);
  const chance = Array.from(mu, (m) => {
    const fg = clip((m - 0.12 - 6.95 * clip(2.433 + 0.135 * (m - 22), 0.35, 6.5)) / 3, 0.5, 2.6);
    // If field goals hit a limit, let touchdowns carry the rest so the average score is right.
    const ptd = clip((m - 0.12 - 3 * fg) / 6.95, 0.2, 7) / n;
    return { td: ptd, fg: clip(Math.min(fg / n, 0.95 - ptd) / (1 - ptd), 0, 1) };
  });
  for (let i = 0; i < N; i++) td[i] = rng.binomial(n, chance[Math.floor(i / sims)].td);
  for (let i = 0; i < N; i++) pts[i] = 6 * td[i] + 3 * rng.binomial(n - td[i], chance[Math.floor(i / sims)].fg);
  const extra = [0.065, 0.885, 0.05];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < 8; j++) {
      const e = rng.category(extra);               // 6, 7 or 8 points
      if (j < td[i]) pts[i] += e;
    }
  }
  for (let i = 0; i < N; i++) if (rng.random() < 0.03) pts[i] += 2;
  return { pts, td };
}

export function overtime(rng: Rng, home: Score, away: Score): void {
  const level: number[] = [];
  for (let i = 0; i < home.pts.length; i++) if (home.pts[i] === away.pts[i]) level.push(i);
  if (!level.length) return;
  // Winning margins in overtime games since 2017: 3 (58%), 6 (30%), 7 (3%), 1 (3%); 6% stay level.
  const by = rng.choice([3, 6, 7, 0], level.length, [0.6, 0.3, 0.04, 0.06]);
  const both = fill(level.length, () => (rng.random() < 0.2 ? 3 : 0)), homeWins = fill(level.length, () => (rng.random() < 0.52 ? 1 : 0));
  level.forEach((i, j) => {
    const won = homeWins[j] ? home : away;
    home.pts[i] += both[j];
    away.pts[i] += both[j];
    won.pts[i] += by[j];
    if (by[j] >= 6) won.td[i]++;
  });
}

/** Resample within each draw so margins of 3, 7 and so on appear as often as they do in real games. Null when no weights are given. */
function keyNumbers(rng: Rng, home: Int32Array, away: Int32Array, draws: number, sims: number, weights: Record<string, number>): Int32Array | null {
  if (!Object.keys(weights).length) return null;
  const table = new Float64Array(80).fill(1), cum = new Float64Array(sims), out = new Int32Array(draws * sims);
  for (const [k, v] of Object.entries(weights)) table[Number(k)] = v;
  const start = fill(draws, () => rng.random());
  for (let d = 0; d < draws; d++) {
    let s = 0;
    for (let i = 0; i < sims; i++) cum[i] = s += table[Math.min(Math.abs(home[d * sims + i] - away[d * sims + i]), 79)];
    for (let i = 0; i < sims; i++) cum[i] /= s;
    for (let i = 0; i < sims; i++) out[d * sims + i] = d * sims + searchsorted(cum, (i + start[d]) / sims);
  }
  // Systematic resampling leaves equal outcomes next to each other; shuffle so later draws stay independent.
  for (let d = 0; d < draws; d++) rng.shuffle(out, d * sims, sims);
  return out;
}

/** One offense in every simulated game. Adds its players to `to`. */
function offense(rng: Rng, side: NflSide, pts: Int32Array, opp: Int32Array, td: Int32Array, oppMu: number, draws: number, sims: number, force: Force, p: Params,
  to: { players: Map<string, Record<string, Int16Array>>; info: Map<string, PlayerInfo>; active: Map<string, Uint8Array> }): void {
  const N = draws * sims, mu = side.mu;
  // How far each simulated margin and total landed from the projection.
  const dm = fill(N, (i) => pts[i] - opp[i] - (mu - oppMu)), dt = fill(N, (i) => pts[i] + opp[i] - (mu + oppMu));
  // Plays. Pass and run volume errors are negatively correlated (-0.28 in 2022-2025 games).
  const e1 = fill(N, () => rng.gauss()), e2 = fill(N, (i) => -0.28 * e1[i] + Math.sqrt(1 - 0.28 ** 2) * rng.gauss());
  const baseA = fill(draws, () => side.attempts + rng.normal(0, 1.6)), baseC = fill(draws, () => side.carries + rng.normal(0, 1.4));
  const att = new Int32Array(N), car = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    const d = Math.floor(i / sims);
    att[i] = clip(rint(baseA[d] - 0.159 * dm[i] + 0.085 * dt[i] + 7 * e1[i]), 10, 68);
    car[i] = clip(rint(baseC[d] + 0.288 * dm[i] + 0.017 * dt[i] + 6 * e2[i]), 6, 60);
  }
  const work = (r: NflPlayer) => -r.snap * (r.trate + r.crate);
  const pl = side.players.filter((r) => r.play > 0 || force[r.id]).sort((a, b) => work(a) - work(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), K = pl.length;
  if (!K) return;
  const cells = draws * K, play = pl.map((r) => (force[r.id] === undefined ? r.play : force[r.id] ? 1 : 0));
  const active = new Uint8Array(cells);
  for (let c = 0; c < cells; c++) active[c] = rng.random() < play[c % K] || pl[c % K].id === side.qb_id ? 1 : 0;

  // Snaps: noise on each role, then the position group is filled back to its usual total.
  const usual = pl.map((r) => { const s = clip(r.snap, 0.01, 0.985); return Math.log(s / (1 - s)); });
  const snaps = fill(cells, (c) => { const s = 1 / (1 + Math.exp(-(usual[c % K] + p.role_noise * rng.gauss()))); return active[c] ? s : 0; });
  for (const g of Object.keys(CAP) as (keyof typeof CAP)[]) {
    const cols = pl.flatMap((r, j) => (r.group === g ? [j] : [])), k = cols.length;
    if (!k) continue;
    const want = new Float64Array(draws), part = new Float64Array(draws * k);
    for (let d = 0; d < draws; d++) {
      let have = 0;
      for (let x = 0; x < k; x++) {
        const c = d * K + cols[x];
        have += snaps[c];
        part[d * k + x] = Math.max(snaps[c], active[c] ? 1e-6 : 1e-9);
      }
      // When someone is out those snaps are shared out in full. When everyone is healthy the regulars keep most of their
      // usual work, so only part of the overlap is taken back (measured on 2023-2025).
      want[d] = have > side.group_total[g] ? have - p.crowd * (have - side.group_total[g]) : side.group_total[g];
    }
    fitTotal(part, k, (d) => want[d], CAP[g]);
    for (let d = 0; d < draws; d++) for (let x = 0; x < k; x++) if (active[d * K + cols[x]]) snaps[d * K + cols[x]] = part[d * k + x];
  }
  pl.forEach((r, j) => { if (r.group === "QB") for (let d = 0; d < draws; d++) snaps[d * K + j] = active[d * K + j] ? 0.97 : 0; });

  // Targets and carries per snap, uncertain in proportion to how little has been seen.
  const tr = fill(cells, (c) => { const r = pl[c % K], n = r.n_t + 14; return rng.gamma(Math.max(n, 0.05)) * (1 / n) * r.trate; });
  const cr = fill(cells, (c) => { const r = pl[c % K], n = r.n_c + 14; return rng.gamma(Math.max(n, 0.05)) * (1 / n) * r.crate; });
  const ws = fill(cells, (c) => (snaps[c] * (tr[c] * (1 - p.new_role * clip(snaps[c] - pl[c % K].snap, 0, 0.6)))) ** p.lead_power);      // fill-ins draw fewer targets per snap
  const wc = fill(cells, (c) => (snaps[c] * cr[c]) ** p.carry_power);
  normalizeRows(ws, K, 1e-9);
  normalizeRows(wc, K, 1e-9);

  // Who gets the ball, with game-to-game variation beyond pure chance. A few players leave early.
  const all = N * K, leaves = new Uint8Array(all), exits = new Float64Array(all);
  for (let c = 0; c < all; c++) leaves[c] = rng.random() < 0.035 ? 1 : 0;
  for (let c = 0; c < all; c++) { const u = rng.random(); exits[c] = leaves[c] ? u * 0.8 : 1; }
  const split = (total: ArrayLike<number>, w: Float64Array, conc: number): Int32Array => {
    const g = new Float64Array(all);
    for (let d = 0, c = 0; d < draws; d++) {
      for (let s = 0; s < sims; s++) {
        for (let j = 0; j < K; j++, c++) {
          const x = w[d * K + j], v = rng.gamma(Math.max(x * conc, 1e-4)) * exits[c];
          g[c] = (x > 0 ? v : 0) + 1e-12;
        }
      }
    }
    normalizeRows(g, K, 0);
    return multinomialRows(rng, total, g, K);
  };
  const thrown = fill(N, (i) => rng.binomial(att[i], 0.957));
  const tgt = split(thrown, ws, p.share_conc), rush = split(car, wc, p.carry_conc);

  // Efficiency: player skill x opponent x quarterback x how well the offense scored in this simulation.
  const catchD = fill(cells, (c) => { const r = pl[c % K], n = r.n_cr + 45; return clip(rng.beta(r.catch * n, (1 - r.catch) * n), 0.2, 0.96); });
  const yprD = fill(cells, (c) => { const r = pl[c % K]; return r.ypr * clip(1 + (rng.gauss() * 0.8) / Math.sqrt(r.n_y + 35), 0.6, 1.5); });
  const fac = pl.map((r) => r.fac_rec ** 0.7 * side.qb_factor);
  let implied = 0;
  pl.forEach((r, j) => {
    let w = 0;
    for (let d = 0; d < draws; d++) w += ws[d * K + j];
    implied += (w / draws) * r.catch * r.ypr * fac[j];
  });
  implied *= 0.957;
  const level = (Math.exp(1.922 + 0.0234 * (mu - 22)) / Math.max(implied, 3.5)) ** 0.5;
  const surprise = fill(N, (i) => Math.exp(0.0142 * (pts[i] - mu) - 0.004 * (att[i] - 33))), usualSurprise = mean(surprise);
  const cmul = new Float64Array(N), ymul = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const x = level * (surprise[i] / usualSurprise);
    cmul[i] = clip(x ** 0.35, 0.6, 1.4);
    ymul[i] = x ** 0.65;
  }
  const catchFac = fac.map((x) => x ** 0.35), yardFac = fac.map((x) => x ** 0.65), shape = pl.map((r) => YPR_SHAPE[r.group]);
  const rec = new Int32Array(all), yds = new Int32Array(all), ryd = new Int32Array(all);
  for (let c = 0; c < all; c++) {
    const i = Math.floor(c / K), j = c - i * K, d = Math.floor(i / sims);
    rec[c] = rng.binomial(tgt[c], clip(catchD[d * K + j] * catchFac[j] * cmul[i], 0.05, 0.97));
  }
  for (let c = 0; c < all; c++) {
    const i = Math.floor(c / K), j = c - i * K, d = Math.floor(i / sims), g = rng.gamma(Math.max(rec[c], 1) * shape[j]);
    if (rec[c]) yds[c] = rint((g * (yprD[d * K + j] * yardFac[j] * ymul[i])) / shape[j]);
  }
  const ypc = pl.map((r) => r.ypc * r.fac_run ** 0.7);
  const ypcD = fill(cells, (c) => ypc[c % K] + ((rng.gauss() * 3.2) / Math.sqrt(pl[c % K].n_yc + 90)) * 2);
  const shock = fill(N, (i) => 0.0268 * (pts[i] - mu) + rng.normal(0, 0.45));
  for (let c = 0; c < all; c++) {
    const i = Math.floor(c / K), j = c - i * K, d = Math.floor(i / sims), n = Math.max(rush[c], 1), skew = 4 / Math.sqrt(n), k = 4 / (skew * skew);
    const z = (rng.gamma(k) - k) / Math.sqrt(k);
    if (rush[c]) ryd[c] = Math.max(rint(rush[c] * (ypcD[d * K + j] + shock[i]) + Math.sqrt(n) * 5.8 * z), -12);
  }

  // Touchdowns: share the simulated team touchdowns among passes, runs and returns.
  const share = side.pass_td_share, kinds = new Float64Array(N * 3);
  for (let i = 0; i < N; i++) { kinds[i * 3] = 0.945 * share; kinds[i * 3 + 1] = 0.945 * (1 - share); kinds[i * 3 + 2] = 0.055; }
  const how = multinomialRows(rng, td, kinds, 3);
  const give = (kind: number, balls: Int32Array, rate: number[]): Int32Array => {
    const w = new Float64Array(all), count = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < K; j++) w[i * K + j] = balls[i * K + j] * rate[j];
      const tot = sum(w, i * K, K);
      if (tot > 0) count[i] = how[i * 3 + kind];
      for (let j = 0; j < K; j++) w[i * K + j] = tot > 0 ? w[i * K + j] / Math.max(tot, 1e-12) : 1 / K;
    }
    return multinomialRows(rng, count, w, K);
  };
  const recTd = give(0, rec, pl.map((r) => r.rtd)), runTd = give(1, rush, pl.map((r) => r.ctd));

  const column = (f: (c: number, i: number) => number, j: number): Int16Array => {
    const out = new Int16Array(N);
    for (let i = 0; i < N; i++) out[i] = f(i * K + j, i);
    return out;
  };
  const meanAtt = mean(att), meanCar = mean(car);
  pl.forEach((r, j) => {
    const on = Uint8Array.from({ length: draws }, (_, d) => active[d * K + j]), live = on.reduce((a, b) => a + b, 0);
    const whenActive = (x: Float64Array) => {
      const kept: number[] = [];
      for (let d = 0; d < draws; d++) if (on[d]) kept.push(x[d * K + j]);
      return live ? mean(kept) : 0;
    };
    const features: Record<string, number> = {
      snap_share: whenActive(snaps), target_share: whenActive(ws), carry_share: whenActive(wc), catch_rate: r.catch, yards_per_catch: r.ypr, yards_per_carry: r.ypc,
      opp_rec_factor: r.fac_rec, opp_run_factor: r.fac_run, games_this_season: r.games, targets_seen: r.n_t, carries_seen: r.n_c,
    };
    let row: Record<string, Int16Array>;
    if (r.id === side.qb_id) {
      const stay = (i: number) => exits[i * K + j], line = (x: Int32Array, i: number) => { let t = 0; for (let c = i * K; c < (i + 1) * K; c++) t += x[c]; return t; };
      const pass_attempts = column((_, i) => rint(att[i] * stay(i) * p.qb_volume), j);
      row = {
        pass_attempts,
        completions: column((_, i) => Math.min(rint(line(rec, i) * stay(i) * (p.qb_volume + 0.012)), pass_attempts[i]), j),
        passing_yards: column((_, i) => rint(line(yds, i) * stay(i)), j),
        passing_tds: column((_, i) => Math.min(rng.binomial(how[i * 3], stay(i)), how[i * 3]), j),
        interceptions: column((_, i) => rng.binomial(pass_attempts[i], clip(side.int_rate * Math.exp(-0.022 * (dm[i] + (mu - oppMu))), 0.004, 0.09)), j),
        rush_attempts: column((c) => rush[c], j), rushing_yards: column((c) => ryd[c], j), touchdowns: column((c) => runTd[c], j), scrimmage_yards: column((c) => ryd[c] + yds[c], j),
      };
      features.yards_per_attempt = side.qb_ypa;
      features.dropbacks_seen = side.qb_dropbacks;
    } else {
      row = {
        receptions: column((c) => rec[c], j), receiving_yards: column((c) => yds[c], j), rush_attempts: column((c) => rush[c], j), rushing_yards: column((c) => ryd[c], j),
        scrimmage_yards: column((c) => yds[c] + ryd[c], j), touchdowns: column((c) => recTd[c] + runTd[c], j),
      };
    }
    if (!live) return;
    Object.assign(features, { team_attempts: meanAtt, team_carries: meanCar, est_routes: features.snap_share * ROUTES[r.group] * meanAtt * 1.075 });
    to.players.set(r.id, row);
    to.active.set(r.id, on);
    to.info.set(r.id, { id: r.id, name: r.name, team: side.code, position: r.group, play: play[j], status: r.status, features });
  });
}

/** Scale each row of k numbers to sum to 1. */
function normalizeRows(x: Float64Array, k: number, floor: number): void {
  for (let at = 0; at < x.length; at += k) {
    const total = Math.max(sum(x, at, k), floor);
    for (let j = at; j < at + k; j++) x[j] /= total;
  }
}
