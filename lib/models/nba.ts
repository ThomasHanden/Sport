/**
 * NBA model: who plays and for how long, then the score, then who produced it.
 *
 * Order of simulation for every game:
 *   1. Decide who is active, then share out 240 minutes. A missing teammate's minutes go to the others.
 *   2. Player and team strength from past margins (opponent-adjusted, weighted by minutes, recent games count more) give
 *      the projected margin and total. Level games go to overtime.
 *   3. Starters lose minutes in blowouts.
 *   4. Team points, rebounds and assists are split by minutes x rate, so one player's gain is another's loss.
 *
 * Exchange prices and sportsbook lines are never read here.
 */
import type { NbaData } from "../feeds/sdvNba";
import { average, clip, decay, dot, groupBy, interp, mean, ridge, rint, searchsorted, sortOrder, sum, type SparseRow } from "../numeric";
import { Rng } from "../random";
import { byNickname } from "../teams";
import { DAY, dayOf, daysBetween, startOfDay, weekday, type Day, type Time } from "../time";
import { fitTotal, Sim, type Force, type PlayerInfo } from "./common";

export const VERSION = "nba-1.0";

// Tuned on 2025-26, with box-score weights from 2023-24 and 2024-25. 2026-27 is held out for testing.
export const P = {
  half_life: 90, prior_season: 0.6, player_shrink: 25, team_shrink: 12, player_total_shrink: 80, team_total_shrink: 10, hca: 1.8, back_to_back: 1.3,
  level_half_life: 25, level_games: 400,       // league scoring level, updated faster than players
  total_scale: 0.94,
  margin_sd: 3.8, total_sd: 5,                 // how wrong the projected margin and total tend to be
  margin_noise: 13.4, total_noise: 18,         // luck within one game
  minutes_half_life: 5, role_noise: 0.1, minutes_noise: 4.3, cap: 39.5, early_exit: 0.02,
  blowout: 0.2, blowout_pivot: 9.5,            // starter minutes lost per point of margin beyond the pivot
  use_half_life: 8, eff_half_life: 35, reb_half_life: 20, ast_half_life: 12, three_half_life: 20,
  points_spread: 2.45, reb_spread: 1.15, ast_spread: 1.15, three_conc: 9,
  ot_band: 0.8,
  use_steady: 25, eff_steady: 120,             // minutes / shots of league-average play mixed in
  points_power: 1.03,                          // how much scoring tilts to the leaders
};
export type Params = typeof P;

const BOX = [
  "points", "field_goals_attempted", "three_point_field_goals_attempted", "free_throws_attempted", "assists", "offensive_rebounds", "defensive_rebounds", "steals", "blocks",
  "turnovers", "fouls",
] as const;
// What one more of each stat per 36 minutes has meant for margin and for total points, all else equal (regression on
// 2023-24 and 2024-25). Used only as a starting point before a player's own on-court results.
const BOX_MARGIN = [1.42, -1.45, 0.47, -0.1, 0.51, 0.79, 0.75, 2.78, 0.2, -3.16, 0.26];
const BOX_TOTAL = [0.96, -0.43, 0.29, -1.08, 1.08, -0.18, -0.9, -2.28, -1.09, 0.7, 2.17];
const BOX_LEAGUE = 225.9;
// Per-minute league rates used to steady small samples.
const LEAGUE = { use: 0.405, eff: 1.16, reb: 0.182, ast: 0.11, three: 0.0555 };

export type Tag = "out" | "doubtful" | "unclear" | "questionable" | "rested" | "probable";
// Chance to play by injury note before any results are in. Updated with this season's results so far.
const TAG_PRIOR: Record<Tag, number> = { out: 0, doubtful: 0.08, unclear: 0.3, questionable: 0.55, rested: 0.8, probable: 0.93 };
const TAG_TEXT: Record<Tag, string> = {
  out: "Out", doubtful: "Doubtful", unclear: "Status unclear", questionable: "Questionable", rested: "Rested last game", probable: "Probable",
};
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const PLAYED = [2, 3, 5];         // regular season, playoffs and play-in, not exhibitions

/** Read one injury note for a game on `day`. */
export function injuryTag(status: string, fantasy: string, comment: string, returns: Day | null, day: Day, injury = ""): Tag {
  const text = comment.toLowerCase(), today = text.includes(WEEKDAYS[weekday(day)]), other = !today && WEEKDAYS.some((w) => text.includes(w));
  if (other && !(returns !== null && returns > day)) {
    // The note is about an earlier game. Sitting that one out to rest usually means playing this one.
    return injury.toLowerCase() === "rest" && text.includes(" out ") ? "rested" : "unclear";
  }
  if (text.includes("probable")) return "probable";
  if (text.includes("doubtful")) return "doubtful";
  if (status === "Out") return fantasy === "GTD" && today ? "questionable" : "out";
  return ["won't play", "will not play", "ruled out", "is out for", "has been ruled"].some((w) => text.includes(w)) ? "out" : "questionable";
}

/** One team's game. */
export interface TeamGame {
  game_id: string;
  season: number;
  ts: Time;
  team: string;
  opp: string;
  home: boolean;
  pts: number;
  opp_pts: number;
  poss: number;
  reb: number;
  ast: number;
  three: number;
}

/** One game, from the home side. */
export interface Meeting {
  game_id: string;
  season: number;
  ts: Time;
  home: string;
  away: string;
  hs: number;
  as: number;
  /** 1 unless the game was at a neutral site. */
  h: number;
}

/** One player's game. */
export interface PlayerGame extends Record<(typeof BOX)[number], number> {
  player_id: string;
  name: string;
  position: string;
  game_id: string;
  season: number;
  ts: Time;
  team: string;
  opp: string;
  home: boolean;
  minutes: number;
  rebounds: number;
  threes: number;
  /** Shots and trips to the line. */
  use: number;
  pra: number;
  double_double: number;
  triple_double: number;
}

/** Everything the simulation needs to know about one player. */
export interface NbaPlayer {
  id: string;
  name: string;
  pos: string;
  minutes: number;
  use: number;
  use_n: number;
  eff: number;
  shots: number;
  reb: number;
  reb_n: number;
  ast: number;
  ast_n: number;
  three: number;
  three_n: number;
  /** Effect on margin and on total points. */
  v: number;
  u: number;
  games: number;
  play: number;
  status: string;
  note: string;
}

export interface NbaSide {
  code: string;
  opp: string;
  players: NbaPlayer[];
  /** Team effect on margin and on total points. */
  strength: number;
  scoring: number;
  rest: number;
  pace: number;
  minutes: number[];
  mu: number;
  /** Rebounds and assists this team averages, and what its opponent allows. */
  own: { reb: number; ast: number };
  allowed: { reb: number; ast: number; three: number };
}

/** A projected game. Plain data: the simulation reads nothing else, so a later request can replay the same games. */
export interface NbaContext {
  league: "NBA";
  season: number;
  home: NbaSide;
  away: NbaSide;
  margin: number;
  total: number;
  /** League scoring level and average total. */
  level: number;
  avg_total: number;
  lg: { reb: number; ast: number; three: number };
  notes: { edge: number; pace: number; league_pace: number; pace_rank: Record<string, number>; report_date: Day | null };
}

export interface NbaGameRow {
  season: number;
  home_team: string;
  away_team: string;
  tip: Time;
  neutral?: boolean;
}

interface Note {
  status: string;
  fantasy: string;
  comment: string;
  injury: string;
  returns: Day | null;
}
type PerTeam = Record<"poss" | "reb" | "ast" | "three", Map<string, number>>;
interface Ratings {
  v: Float64Array;
  u: Float64Array;
  T: Map<string, number>;
  Tt: Map<string, number>;
  L: number;
  avg_total: number;
  lg: Record<"poss" | "reb" | "ast" | "three", number>;
  own: PerTeam;
  allowed: PerTeam;
}

const byMinutes = (a: NbaPlayer, b: NbaPlayer) => b.minutes - a.minutes || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export class NbaModel {
  readonly version = VERSION;
  readonly p: Params;
  readonly tg: TeamGame[];
  readonly g: Meeting[];
  readonly pg: PlayerGame[];
  readonly byPlayer: Map<string, PlayerGame[]>;
  readonly teamPlayers: Map<string, PlayerGame[]>;
  readonly teams: string[];
  /** Player -> column in the strength regression. */
  private readonly pix: Map<string, number>;
  /** Who was on the floor in each game: column and signed share of 48 minutes. */
  private readonly floor: { cols: number[]; vals: number[] }[];
  private readonly teamTimes: Map<string, Time[]>;
  private readonly tips = new Map<string, Time[]>();
  private readonly snapshots = new Map<Day, Map<string, Map<string, Note>>>();
  private readonly tagLog: { ts: Time; tag: Tag; played: boolean }[] = [];
  private readonly cache = new Map<string, Ratings>();

  constructor(readonly data: NbaData, params: Partial<Params> = {}) {
    this.p = { ...P, ...params };
    const rows = data.team.filter((t) => PLAYED.includes(t.season_type) && t.team_score !== null && t.team_score > 60 && t.tip !== null);
    const num = (x: number | null) => x ?? NaN;
    this.tg = Array.from(sortOrder(rows.map((r) => r.tip!)), (i) => rows[i]).map((t) => ({
      game_id: t.game_id, season: t.season, ts: t.tip!, team: t.team_abbreviation, opp: t.opponent_team_abbreviation, home: t.team_home_away === "home", pts: t.team_score!,
      opp_pts: num(t.opponent_team_score),
      poss: num(t.field_goals_attempted) + 0.44 * num(t.free_throws_attempted) - num(t.offensive_rebounds) + num(t.total_turnovers ?? t.turnovers),
      reb: num(t.total_rebounds), ast: num(t.assists), three: num(t.three_point_field_goals_made),
    }));
    const neutral = new Set(data.schedule.filter((s) => s.neutral_site).map((s) => s.game_id)), aways = new Set(this.tg.filter((t) => !t.home).map((t) => t.game_id));
    this.g = this.tg.filter((t) => t.home && aways.delete(t.game_id)).map((t) => ({
      game_id: t.game_id, season: t.season, ts: t.ts, home: t.team, away: t.opp, hs: t.pts, as: t.opp_pts, h: neutral.has(t.game_id) ? 0 : 1,
    }));
    this.teams = [...new Set(this.g.flatMap((g) => [g.home, g.away]))].sort();

    const row = new Map(this.g.map((g, i) => [g.game_id, i]));
    this.pg = data.player.filter((p) => (p.minutes ?? 0) > 0 && PLAYED.includes(p.season_type) && row.has(p.game_id)).map((p): PlayerGame => {
      const g = this.g[row.get(p.game_id)!], home = p.home_away === "home", box = Object.fromEntries(BOX.map((c) => [c, p[c] ?? 0])) as Record<(typeof BOX)[number], number>;
      const tens = [p.points, p.rebounds, p.assists, p.steals, p.blocks].filter((x) => (x ?? 0) >= 10).length;
      return {
        ...box, player_id: p.athlete_id, name: p.athlete_display_name, position: p.athlete_position_abbreviation ?? "", game_id: p.game_id, season: p.season, ts: g.ts,
        team: p.team_abbreviation, opp: home ? g.away : g.home, home, minutes: p.minutes!, rebounds: p.rebounds ?? 0, threes: p.three_point_field_goals_made ?? 0,
        use: box.field_goals_attempted + 0.44 * box.free_throws_attempted, pra: num(p.points) + num(p.rebounds) + num(p.assists),
        double_double: tens >= 2 ? 1 : 0, triple_double: tens >= 3 ? 1 : 0,
      };
    }).sort((a, b) => a.ts - b.ts || (a.game_id < b.game_id ? -1 : a.game_id > b.game_id ? 1 : 0));
    this.byPlayer = groupBy(this.pg, (r) => r.player_id);
    this.teamPlayers = groupBy(this.pg, (r) => r.team);
    this.pix = new Map([...this.byPlayer.keys()].sort().map((id, i) => [id, i]));
    this.floor = this.g.map(() => ({ cols: [], vals: [] }));
    for (const r of this.pg) {
      const f = this.floor[row.get(r.game_id)!];
      f.cols.push(this.pix.get(r.player_id)!);
      f.vals.push(((r.home ? 1 : -1) * r.minutes) / 48);
    }
    this.teamTimes = new Map([...groupBy(this.tg, (t) => t.team)].map(([team, f]) => [team, f.map((t) => t.ts)]));
    for (const s of data.schedule) {
      if (s.tip === null || !PLAYED.includes(s.season_type) || ["STATUS_POSTPONED", "STATUS_CANCELED"].includes(s.status_type_name)) continue;
      for (const team of [s.home_abbreviation, s.away_abbreviation]) this.tips.set(team, [...(this.tips.get(team) ?? []), s.tip]);
    }
    this.readInjuries();
  }

  // -- injuries --------------------------------------------------------------------------------
  private readInjuries(): void {
    for (const r of this.data.injuries) {
      const team = byNickname("NBA", r.team_display_name);
      if (!team) continue;
      const day = this.snapshots.get(r.as_of_date) ?? new Map<string, Map<string, Note>>(), mine = day.get(team.code) ?? new Map<string, Note>();
      const back = /^\d{4}-\d{2}-\d{2}/.exec(r.detail_return_date ?? "");
      mine.set(r.athlete_id, { status: r.status ?? "", fantasy: r.detail_fantasy_status ?? "", comment: r.short_comment ?? "", injury: r.detail_type ?? "", returns: back ? back[0] : null });
      day.set(team.code, mine);
      this.snapshots.set(r.as_of_date, day);
    }
    const played = new Set(this.pg.map((r) => `${r.game_id}|${r.player_id}`)), season = Math.max(...this.g.map((g) => g.season));
    for (const g of this.g) {
      if (g.season !== season) continue;
      const day = dayOf(g.ts);
      for (const team of [g.home, g.away]) {
        for (const [id, n] of this.snapshots.get(day)?.get(team) ?? []) {
          this.tagLog.push({ ts: g.ts, tag: injuryTag(n.status, n.fantasy, n.comment, n.returns, day, n.injury), played: played.has(`${g.game_id}|${id}`) });
        }
      }
    }
  }

  /** Chance to play given the note, from this season's games before a moment. */
  private tagRate(tag: Tag, at: Time): number {
    if (tag === "out") return 0;
    const f = this.tagLog.filter((x) => x.ts < at && x.tag === tag);
    return (f.filter((x) => x.played).length + 12 * TAG_PRIOR[tag]) / (f.length + 12);
  }

  /** Latest report for game day. Each file is captured late the evening before the date it carries. */
  private injuryReport(team: string, day: Day): { date: Day | null; notes: Map<string, Note> } {
    let date: Day | null = null;
    for (const d of this.snapshots.keys()) if (d <= day && (date === null || d > date)) date = d;
    return { date, notes: (date && this.snapshots.get(date)!.get(team)) || new Map() };
  }

  // -- strength --------------------------------------------------------------------------------
  /** Strengths as of the start of game day, Eastern. Every game that day shares them. */
  ratings(day: Day, season: number): Ratings {
    const key = `${day}|${season}`, have = this.cache.get(key);
    if (have) return have;
    const p = this.p, at = startOfDay(day), n = this.pix.size, nt = this.teams.length;
    const tr = this.g.flatMap((g, i) => (g.ts < at && g.season >= season - 2 ? [i] : []));
    // The offseason should not count as ageing; the prior-season factor handles it.
    const days = tr.map((i) => { const g = this.g[i], d = (at - g.ts) / DAY; return g.season < season ? Math.max(d - 120 * (season - g.season), 0) : d; });
    const w = tr.map((i, r) => decay(days[r], p.half_life) * p.prior_season ** (season - this.g[i].season));

    // A starting point for each player from past box scores.
    const sums = new Float64Array(n * BOX.length), mins = new Float64Array(n);
    for (const r of this.pg) {
      if (r.ts >= at || r.season < season - 3) continue;
      const pw = decay((at - r.ts) / DAY, 200), i = this.pix.get(r.player_id)!;
      BOX.forEach((c, j) => { sums[i * BOX.length + j] += r[c] * pw; });
      mins[i] += r.minutes * pw;
    }
    const played = sum(mins), v = new Float64Array(n), u = new Float64Array(n);
    BOX.forEach((_, j) => {
      let all = 0;
      for (let i = 0; i < n; i++) all += sums[i * BOX.length + j];
      const league = all / played;
      for (let i = 0; i < n; i++) {
        const rate = ((sums[i * BOX.length + j] + 400 * league) / (mins[i] + 400) - league) * 36;
        v[i] += rate * BOX_MARGIN[j];
        u[i] += rate * BOX_TOTAL[j];
      }
    });

    // Then the player's own results: who was on the floor explains margins and totals, shrunk toward that starting point.
    const used = [...new Set(tr.flatMap((i) => this.floor[i].cols))].sort((a, b) => a - b), place = new Map(used.map((c, k) => [c, k])), m = used.length;
    const ix = new Map(this.teams.map((t, i) => [t, m + i]));
    const rows = (signed: boolean): SparseRow[] => tr.map((i) => {
      const { cols, vals } = this.floor[i], g = this.g[i], c = cols.map((x) => place.get(x)!);
      return signed ? { cols: [...c, ix.get(g.home)!, ix.get(g.away)!], vals: [...vals, 1, -1] }
        : { cols: [...c, ix.get(g.home)!, ix.get(g.away)!, m + nt], vals: [...vals.map(Math.abs), 1, 1, 1] };
    });
    const penalty = (player: number, team: number) => [...used.map(() => player), ...this.teams.map(() => team)];
    const margins = tr.map((i) => this.g[i].hs - this.g[i].as - p.hca * this.g[i].h), totals = tr.map((i) => this.g[i].hs + this.g[i].as);
    const b = ridge(rows(true), margins, w, penalty(p.player_shrink, p.team_shrink), [...used.map((i) => v[i]), ...this.teams.map(() => 0)]);
    const Xt = rows(false);
    const c = ridge(Xt, totals, w, [...penalty(p.player_total_shrink, p.team_total_shrink), 1e-6], [...used.map((i) => u[i]), ...this.teams.map(() => 0), BOX_LEAGUE]);
    used.forEach((i, k) => { v[i] = b[k]; u[i] = c[k]; });
    // League scoring drifts within a season, so let recent games move the overall level.
    const left = Xt.map((x, r) => { let fit = 0; for (let k = 0; k < x.cols.length; k++) fit += x.vals[k] * c[x.cols[k]]; return totals[r] - fit; });
    const lw = tr.map((i, r) => (this.g[i].season === season ? decay(days[r], p.level_half_life) : 0));
    const level = dot(lw, left) / (sum(lw) + p.level_games * 0.2);

    const stats = ["poss", "reb", "ast", "three"] as const;
    const f = this.tg.filter((t) => t.ts < at && t.season >= season - 1 && stats.every((s) => !Number.isNaN(t[s])))
      .map((t) => ({ t, w: decay((at - t.ts) / DAY, 45) * (t.season < season ? 0.15 : 1) }));
    const lg = Object.fromEntries(stats.map((s) => [s, sum(f.map((x) => x.t[s] * x.w)) / sum(f.map((x) => x.w))])) as Ratings["lg"];
    const table = (who: "team" | "opp"): PerTeam => {
      const groups = groupBy(f, (x) => x.t[who]);
      return Object.fromEntries(stats.map((s) =>
        [s, new Map([...groups].map(([team, xs]) => [team, (sum(xs.map((x) => x.t[s] * x.w)) + 6 * lg[s]) / (sum(xs.map((x) => x.w)) + 6)]))])) as PerTeam;
    };
    const out: Ratings = {
      v, u, T: new Map(this.teams.map((t, i) => [t, b[m + i]])), Tt: new Map(this.teams.map((t, i) => [t, c[m + i]])), L: c[m + nt] + level, avg_total: average(totals, w), lg,
      own: table("team"), allowed: table("opp"),
    };
    this.cache.set(key, out);
    return out;
  }

  // -- one team --------------------------------------------------------------------------------
  private player(id: string, at: Time, season: number, R: Ratings): (NbaPlayer & { last_team: string }) | null {
    const f = this.byPlayer.get(id)?.filter((r) => r.ts < at && r.season >= season - 1);
    if (!f?.length) return null;
    const p = this.p, n = f.length, last = this.byPlayer.get(id)!.at(-1)!, mins = f.map((r) => r.minutes);
    const weights = (halfLife: number, old: number) => f.map((r, i) => decay(n - 1 - i, halfLife) * (r.season < season ? old : 1));
    const mw = weights(p.minutes_half_life, 0.35);
    const rate = (col: "use" | "rebounds" | "assists" | "threes", halfLife: number, league: number, k: number): [number, number] => {
      const w = weights(halfLife, 0.6), m = dot(w, mins);
      return [(dot(w, f.map((r) => r[col])) + k * league) / (m + k), m];
    };
    const [use, use_n] = rate("use", p.use_half_life, LEAGUE.use, p.use_steady), ew = weights(p.eff_half_life, 0.6), shots = dot(ew, f.map((r) => r.use));
    const [reb, reb_n] = rate("rebounds", p.reb_half_life, LEAGUE.reb, 60), [ast, ast_n] = rate("assists", p.ast_half_life, LEAGUE.ast, 60);
    const [three, three_n] = rate("threes", p.three_half_life, LEAGUE.three, 80), i = this.pix.get(id)!;
    return {
      id, name: last.name, pos: last.position, minutes: dot(mw, mins) / sum(mw), use, use_n, eff: (dot(ew, f.map((r) => r.points)) + p.eff_steady * LEAGUE.eff) / (shots + p.eff_steady),
      shots, reb, reb_n, ast, ast_n, three, three_n, v: R.v[i], u: R.u[i], games: f.filter((r) => r.season === season).length, play: 1, status: "", note: "", last_team: f[n - 1].team,
    };
  }

  /** Days without a game before this one. Read from the schedule, so games still to be played count. */
  private daysOff(team: string, tip: Time, day: Day): number {
    const before = (this.tips.get(team) ?? []).filter((t) => t < tip);
    return before.length ? Math.max(daysBetween(dayOf(Math.max(...before)), day) - 1, 0) : 2;
  }

  private side(team: string, opp: string, at: Time, day: Day, season: number, R: Ratings, overrides: Record<string, string>, participants: Iterable<string> | undefined, useRoster: boolean): NbaSide {
    const lg = R.lg, side: NbaSide = {
      code: team, opp, players: [], strength: R.T.get(team)!, scoring: R.Tt.get(team)!, rest: this.daysOff(team, at, day), pace: R.own.poss.get(team) ?? lg.poss, minutes: [], mu: 0,
      own: { reb: R.own.reb.get(team) ?? lg.reb, ast: R.own.ast.get(team) ?? lg.ast },
      allowed: { reb: R.allowed.reb.get(opp) ?? lg.reb, ast: R.allowed.ast.get(opp) ?? lg.ast, three: R.allowed.three.get(opp) ?? lg.three },
    };
    if (participants) {                                 // tuning only: the players who took part are known
      for (const id of participants) {
        const row = this.player(id, at, season, R), i = this.pix.get(id), last = this.byPlayer.get(id)?.at(-1);
        if (row) { const { last_team: _, ...rest } = row; side.players.push(rest); }
        else if (i !== undefined && last) {
          side.players.push({
            id, name: last.name, pos: last.position, minutes: 12, use: LEAGUE.use, use_n: 0, eff: 1.08, shots: 0, reb: LEAGUE.reb, reb_n: 0, ast: LEAGUE.ast, ast_n: 0,
            three: LEAGUE.three, three_n: 0, v: R.v[i], u: R.u[i], games: 0, play: 1, status: "", note: "",
          });
        }
      }
      return side;
    }
    const past = (this.teamTimes.get(team) ?? []).filter((t) => t < at), recent = past.slice(-12), f = (this.teamPlayers.get(team) ?? []).filter((r) => r.ts < at);
    const report = this.injuryReport(team, day).notes;
    let ids = new Set(f.filter((r) => r.season === season || (past.length < 3 && r.season === season - 1)).map((r) => r.player_id));
    if (useRoster && this.data.roster.length) {
      const mine = new Set(this.data.roster.filter((r) => r.team_abbreviation === team).map((r) => r.athlete_id));
      if (mine.size >= 10) ids = new Set([...[...ids].filter((i) => mine.has(i)), ...[...mine].filter((i) => this.byPlayer.has(i))]);
    }
    const w = recent.map((_, i) => decay(recent.length - 1 - i, 4));
    for (const id of ids) {
      const found = this.player(id, at, season, R);
      if (!found || (!useRoster && found.last_team !== team)) continue;
      const { last_team: _, ...row } = found;
      const seen = new Set(this.byPlayer.get(id)!.filter((r) => r.ts < at && r.team === team).map((r) => r.ts)), on = recent.map((t) => (seen.has(t) ? 1 : 0));
      const rate = recent.length ? (dot(w, on) + 0.35) / (sum(w) + 0.7) : 0.8, missed = recent.length - 1 - on.lastIndexOf(1);
      const note = report.get(id), choice = overrides[id];
      if (note) {
        const tag = injuryTag(note.status, note.fantasy, note.comment, note.returns, day, note.injury);
        row.play = this.tagRate(tag, at);
        row.status = TAG_TEXT[tag] + (note.injury && tag !== "rested" ? ` (${note.injury.toLowerCase()})` : "");
        row.note = note.comment;
        if (tag !== "out" && row.minutes < 12 && missed >= 2) row.play *= Math.max(rate, 0.2);
      } else if (missed === 0) {
        row.play = row.minutes >= 15 ? Math.max(rate, 0.985) : Math.max(Math.min(rate + 0.05, 0.98), 0.5);
      } else if (row.minutes >= 20 && row.games >= 1) {             // a rotation player no longer listed as hurt
        row.play = missed === 1 ? 0.9 : missed === 2 ? 0.85 : missed <= 12 ? 0.7 : 0.3;
        row.status = missed > 1 ? `Missed the last ${missed} games, not on the report` : "Missed the last game, not on the report";
        row.minutes *= 0.92;
      } else {
        row.play = missed <= 4 ? rate : 0;
      }
      if (choice === "out" || choice === "active") {
        row.play = choice === "out" ? 0 : 1;
        row.status = `Set to ${choice} by you`;
      }
      if (row.play < 0.1) row.play = 0;
      side.players.push(row);
    }
    side.players.sort(byMinutes);
    return side;
  }

  // -- public ----------------------------------------------------------------------------------
  /**
   * Projections for one game using only games that tipped off before it. Ages are counted back from the game, never from
   * the clock, so the same data always gives the same numbers.
   */
  context(game: NbaGameRow, overrides: Record<string, string> = {}, participants: Record<string, Iterable<string>> = {}, useRoster = true): NbaContext {
    const { tip: at, season, home_team: h, away_team: a } = game, day = dayOf(at), R = this.ratings(day, season), p = this.p;
    const home = this.side(h, a, at, day, season, R, overrides, participants[h], useRoster), away = this.side(a, h, at, day, season, R, overrides, participants[a], useRoster);
    const edge = (game.neutral ? 0 : p.hca) + p.back_to_back * ((away.rest === 0 ? 1 : 0) - (home.rest === 0 ? 1 : 0));
    for (const side of [home, away]) {
      if (!side.players.length || sum(side.players.map((r) => r.play)) < 5) throw new RangeError(`Fewer than five ${side.code} players have a usable projection`);
      const likely = Float64Array.from(side.players, (r) => Math.max(r.minutes * r.play, 1e-6));
      side.minutes = Array.from(fitTotal(likely, likely.length, () => 240, p.cap));
    }
    const ctx: NbaContext = {
      league: "NBA", season, home, away, margin: 0, total: 0, level: R.L, avg_total: R.avg_total, lg: { reb: R.lg.reb, ast: R.lg.ast, three: R.lg.three },
      notes: {
        edge, pace: R.lg.poss + 0.8 * (home.pace - R.lg.poss + (away.pace - R.lg.poss)), league_pace: R.lg.poss,
        pace_rank: Object.fromEntries([...this.teams].sort((x, y) => (R.own.poss.get(y) ?? R.lg.poss) - (R.own.poss.get(x) ?? R.lg.poss)).map((t, i) => [t, i + 1])),
        report_date: this.injuryReport(h, day).date,
      },
    };
    [ctx.margin, ctx.total] = expected(ctx, home.minutes, away.minutes, 0, p);
    home.mu = (ctx.total + ctx.margin) / 2;
    away.mu = (ctx.total - ctx.margin) / 2;
    return ctx;
  }

  simulate(ctx: NbaContext, draws: number, sims: number, seed: number, force: Force = {}): Sim {
    return simulateNba(ctx, draws, sims, seed, force, this.p);
  }
}

/** Projected margin and total when these minutes are played. `row` picks one draw out of a longer list. */
function expected(ctx: NbaContext, mh: ArrayLike<number>, ma: ArrayLike<number>, row: number, p: Params): [number, number] {
  const { home, away } = ctx;
  const over = (side: NbaSide, m: ArrayLike<number>, k: "v" | "u") => {
    const n = side.players.length;
    let out = 0;
    for (let j = 0; j < n; j++) out += m[row * n + j] * side.players[j][k];
    return out / 48;
  };
  const margin = ctx.notes.edge + over(home, mh, "v") - over(away, ma, "v") + home.strength - away.strength;
  const total = ctx.level + over(home, mh, "u") + over(away, ma, "u") + home.scoring + away.scoring;
  return [margin, ctx.avg_total + p.total_scale * (total - ctx.avg_total)];
}

// -- simulation ---------------------------------------------------------------------------------
const fill = (n: number, f: (i: number) => number): Float64Array => {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = f(i);
  return out;
};

/** Who is active in each draw, and the minutes each would usually get with that group. */
interface Lineup {
  minutes: Float64Array;
  active: Uint8Array;
  play: number[];
}

/** Play the game draws x sims times. `force` pins named players active (true) or out (false). */
export function simulateNba(ctx: NbaContext, draws: number, sims: number, seed: number, force: Force = {}, p: Params = P): Sim {
  const rng = new Rng(seed), N = draws * sims;
  const home = lineup(rng, ctx.home, draws, force, p), away = lineup(rng, ctx.away, draws, force, p);
  const mus = Array.from({ length: draws }, (_, d) => expected(ctx, home.minutes, away.minutes, d, p));
  const margin = fill(draws, (d) => mus[d][0] + rng.normal(0, p.margin_sd)), total = fill(draws, (d) => mus[d][1] + rng.normal(0, p.total_sd));
  const { M, T, ot } = score(rng, margin, total, sims, p);
  const ptsH = Int32Array.from(M, (m, i) => Math.floor((T[i] + m) / 2)), ptsA = ptsH.map((x, i) => x - M[i]);
  const players = new Map<string, Record<string, Int16Array>>(), info = new Map<string, PlayerInfo>(), active = new Map<string, Uint8Array>(), to = { players, info, active };
  const muH = mus.map(([m, t]) => (t + m) / 2), muA = mus.map(([m, t]) => (t - m) / 2), gap = M.map(Math.abs);
  box(rng, ctx, ctx.home, home, ptsH, ptsA, muH, mus.map(([, t], d) => t - muH[d]), gap, ot, draws, sims, p, to);
  box(rng, ctx, ctx.away, away, ptsA, ptsH, muA, mus.map(([, t], d) => t - muA[d]), gap, ot, draws, sims, p, to);
  const overtime = ot.reduce((a, b) => a + b, 0) / N;
  return new Sim("NBA", draws, sims, ptsH, ptsA, players, info, active, { home: ctx.home.code, away: ctx.away.code, seed, version: VERSION, overtime });
}

function lineup(rng: Rng, side: NbaSide, draws: number, force: Force, p: Params): Lineup {
  const rows = side.players, K = rows.length, play = rows.map((r) => (force[r.id] === undefined ? r.play : force[r.id] ? 1 : 0));
  const active = new Uint8Array(draws * K);
  for (let c = 0; c < active.length; c++) active[c] = rng.random() < play[c % K] ? 1 : 0;
  // Too few bodies in a draw: call up the likeliest others.
  const likeliest = rows.map((r, j) => ({ j, score: play[j] + 1e-3 * r.minutes })).sort((a, b) => b.score - a.score).filter((x) => play[x.j] > 0).slice(0, 9);
  for (let d = 0; d < draws; d++) {
    let need = 8;
    for (let j = 0; j < K; j++) need -= active[d * K + j];
    for (const { j } of likeliest) {
      if (need <= 0) break;
      if (!active[d * K + j]) { active[d * K + j] = 1; need--; }
    }
  }
  const minutes = fill(draws * K, (c) => {
    const m = rows[c % K].minutes * Math.exp(p.role_noise * rng.gauss());
    return active[c] ? Math.max(m, 1.5) : 1e-9;
  });
  fitTotal(minutes, K, () => 240, p.cap);
  for (let c = 0; c < minutes.length; c++) if (!active[c]) minutes[c] = 0;
  return { minutes, active, play };
}

/** Final margins and totals, and which games went to overtime. */
function score(rng: Rng, margin: Float64Array, total: Float64Array, sims: number, p: Params): { M: Int32Array; T: Int32Array; ot: Uint8Array } {
  const N = margin.length * sims, at = (i: number) => Math.floor(i / sims);
  const raw = fill(N, (i) => margin[at(i)] + rng.normal(0, p.margin_noise)), t = fill(N, (i) => total[at(i)] + rng.normal(0, p.total_noise));
  const ot = Uint8Array.from(raw, (x) => (Math.abs(x) < p.ot_band ? 1 : 0));            // level after four quarters
  const M = Int32Array.from(raw, (x) => rint(x) || (x > 0 ? 1 : -1)), level: number[] = [];
  ot.forEach((x, i) => { if (x) level.push(i); });
  if (level.length) {
    // Overtime winning margins, 2023-24 to 2025-26: mostly 1 to 9 points.
    const size = rng.choice([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], level.length, [9, 13, 12, 11, 11, 11, 10, 8, 6, 4, 3, 2].map((x) => x / 100));
    level.forEach((i, j) => { M[i] = rng.random() < 1 / (1 + Math.exp(-margin[at(i)] / 8)) ? size[j] : -size[j]; });
    for (const i of level) t[i] += rng.normal(21, 5);
  }
  const T = Int32Array.from(t, (x) => rint(Math.max(x, 150)));
  for (let i = 0; i < N; i++) if ((T[i] + M[i]) % 2) T[i]++;                              // points must split into two whole scores
  return { M, T, ot };
}

/** One team's box score in every simulated game. Adds its players to `to`. */
function box(rng: Rng, ctx: NbaContext, side: NbaSide, line: Lineup, pts: Int32Array, opp: Int32Array, mu: number[], oppMu: number[], gap: Int32Array, ot: Uint8Array,
  draws: number, sims: number, p: Params, to: { players: Map<string, Record<string, Int16Array>>; info: Map<string, PlayerInfo>; active: Map<string, Uint8Array> }): void {
  const N = draws * sims, full = side.players.length;
  const cols = side.players.flatMap((_, j) => { for (let d = 0; d < draws; d++) if (line.active[d * full + j]) return [j]; return []; });
  const rows = cols.map((j) => side.players[j]), K = rows.length, cells = draws * K, all = N * K;
  const m0 = fill(cells, (c) => line.minutes[Math.floor(c / K) * full + cols[c % K]]), on = Uint8Array.from(m0, (_, c) => line.active[Math.floor(c / K) * full + cols[c % K]]);

  // Minutes: noise, blowouts, the odd early exit, then back to a full 240 (265 with overtime).
  const starter = m0.map((m) => clip((m - 18) / 12, 0, 1)), swing = m0.map((m) => interp(m, [0, 10, 18, 26, 34], [0.5, 1.15, 1.2, 1.1, 0.95]));       // bench roles swing most
  const mins = new Float64Array(all), leaves = new Uint8Array(all);
  for (let i = 0, c = 0; i < N; i++) {
    const at = Math.floor(i / sims) * K, bend = clip(p.blowout * (p.blowout_pivot - gap[i]), -6.5, 1.9);
    for (let j = 0; j < K; j++, c++) mins[c] = m0[at + j] + starter[at + j] * bend + swing[at + j] * p.minutes_noise * rng.gauss();
  }
  for (let c = 0; c < all; c++) leaves[c] = rng.random() < p.early_exit ? 1 : 0;
  for (let c = 0; c < all; c++) { const u = rng.random(); if (leaves[c]) mins[c] *= u; }
  for (let i = 0; i < N; i++) {
    const at = Math.floor(i / sims) * K, stretch = ot[i] ? 265 / 240 : 1;
    for (let j = 0; j < K; j++) mins[i * K + j] = on[at + j] ? clip(mins[i * K + j], 1, 46) : 0;
    const scale = 240 / sum(mins, i * K, K);
    for (let j = i * K; j < (i + 1) * K; j++) mins[j] = Math.min(mins[j] * scale, 47) * stretch;
  }

  /** Uncertain per-minute rate: the more minutes seen, the tighter. */
  const rate = (r: number[], n: number[], k: number) => {
    const shape = r.map((x, j) => Math.max(((n[j] + 60) * x) / k, 0.6));
    return fill(cells, (c) => (r[c % K] * rng.gamma(shape[c % K])) / shape[c % K]);
  };
  /** Split a team total into whole numbers: expected share by weight, with the usual game-to-game variation. */
  const split = (total: ArrayLike<number>, weight: (c: number, cell: number) => number, spread: number): Int32Array => {
    const w = new Float64Array(K), g = new Float64Array(K), out = new Int32Array(all);
    for (let i = 0; i < N; i++) {
      const at = Math.floor(i / sims) * K;
      for (let j = 0; j < K; j++) w[j] = weight(i * K + j, at + j);
      const tot = Math.max(sum(w), 1e-9);
      for (let j = 0; j < K; j++) { const x = w[j] / tot, v = rng.gamma(Math.max((x * total[i]) / spread, 1e-3)); g[j] = x > 0 ? v : 0; }
      const got = Math.max(sum(g), 1e-12);
      for (let j = 0; j < K; j++) out[i * K + j] = rint((g[j] / got) * total[i]);
    }
    return out;
  };
  /** What these players would total by their own rates, for each draw. */
  const own = (r: Float64Array) => fill(draws, (d) => sum(fill(K, (j) => m0[d * K + j] * r[d * K + j])));

  const use = rate(rows.map((r) => r.use), rows.map((r) => r.use_n), 1.3), eff = fill(cells, (c) => rows[c % K].eff * (1 + (rng.gauss() * 0.9) / Math.sqrt(rows[c % K].shots + 200)));
  const points = split(pts, (c, x) => (mins[c] * (use[x] * eff[x])) ** p.points_power, p.points_spread);
  const { lg, notes: { pace } } = ctx;
  const r_rate = rate(rows.map((r) => r.reb), rows.map((r) => r.reb_n), 1.1), a_rate = rate(rows.map((r) => r.ast), rows.map((r) => r.ast_n), 1.1);
  const t_rate = rate(rows.map((r) => r.three), rows.map((r) => r.three_n), 1.1);
  const byRate = own(r_rate), teamReb = fill(N, (i) => {
    const d = Math.floor(i / sims), base = byRate[d] * 0.5 + 0.5 * side.own.reb + 0.6 * (side.allowed.reb - lg.reb);
    return Math.max(base + 0.35 * (pace - side.pace) + 0.046 * (pts[i] - mu[d]) - 0.22 * (opp[i] - oppMu[d]) + (ot[i] ? 4 : 0) + rng.normal(0, 5.2), 22);
  });
  const rebounds = split(teamReb, (c, x) => mins[c] * r_rate[x], p.reb_spread);
  const byPass = own(a_rate), teamAst = fill(N, (i) => {
    const d = Math.floor(i / sims), base = byPass[d] * 0.6 + 0.4 * side.own.ast + 0.5 * (side.allowed.ast - lg.ast);
    return Math.max(base + 0.262 * (pts[i] - mu[d]) + rng.normal(0, 3.7), 8);
  });
  const assists = split(teamAst, (c, x) => mins[c] * a_rate[x], p.ast_spread);

  // Threes are part of a player's points: choose how many of the baskets were threes.
  const tries = points.map((x) => Math.floor(x / 3)), fac = (side.allowed.three / lg.three) ** 0.6, want = new Float64Array(K), could = new Float64Array(K), usual = new Float64Array(K);
  for (let c = 0; c < all; c++) { want[c % K] += mins[c] * t_rate[Math.floor(c / K / sims) * K + (c % K)]; could[c % K] += tries[c]; }
  for (let c = 0; c < cells; c++) usual[c % K] += t_rate[c];
  const share = want.map((x, j) => clip((x * fac) / Math.max(could[j], 1e-9), 0, 0.93));
  const qd = fill(cells, (c) => clip(share[c % K] * (t_rate[c] / Math.max(usual[c % K] / draws, 1e-9)), 1e-4, 0.97));
  const made = fill(all, (c) => { const q = qd[Math.floor(c / K / sims) * K + (c % K)]; return clip(rng.beta(q * p.three_conc, (1 - q) * p.three_conc), 0, 1); });
  const threes = new Int32Array(all);
  for (let c = 0; c < all; c++) threes[c] = rng.binomial(tries[c], made[c]);

  const leagueUse = average(rows.map((r) => r.use), rows.map((r) => Math.max(r.minutes, 0.1)));
  rows.forEach((r, j) => {
    const live = Uint8Array.from({ length: draws }, (_, d) => on[d * K + j]);
    let n = 0, played = 0, scored = 0, team = 0;
    for (let i = 0; i < N; i++) if (live[Math.floor(i / sims)]) { n++; played += mins[i * K + j]; scored += points[i * K + j]; team += pts[i]; }
    if (played / n < 8) return;                            // garbage-time roles are too unstable to price
    const column = (f: (c: number) => number) => { const out = new Int16Array(N); for (let i = 0; i < N; i++) out[i] = f(i * K + j); return out; };
    const tens = (c: number) => (points[c] >= 10 ? 1 : 0) + (rebounds[c] >= 10 ? 1 : 0) + (assists[c] >= 10 ? 1 : 0);
    to.players.set(r.id, {
      points: column((c) => points[c]), rebounds: column((c) => rebounds[c]), assists: column((c) => assists[c]), threes: column((c) => threes[c]),
      pra: column((c) => points[c] + rebounds[c] + assists[c]), double_double: column((c) => (tens(c) >= 2 ? 1 : 0)), triple_double: column((c) => (tens(c) >= 3 ? 1 : 0)),
    });
    to.active.set(r.id, live);
    to.info.set(r.id, {
      id: r.id, name: r.name, team: side.code, position: r.pos, play: line.play[cols[j]], status: r.status,
      features: {
        minutes: played / n, recent_minutes: r.minutes, usage: r.use / leagueUse, shots_per_36: 36 * r.use, points_per_shot: r.eff, rebounds_per_36: 36 * r.reb, assists_per_36: 36 * r.ast,
        threes_per_36: 36 * r.three, share_of_points: scored / n / Math.max(team / n, 1), games_this_season: r.games, on_off: r.v,
      },
    });
  });
}
