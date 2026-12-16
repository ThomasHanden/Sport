/** Turn pasted lines into verified games, or say exactly why a line was skipped. */
import type { League } from "./contracts";
import { feedStatus, gameTitle, type FeedStatus, type Game } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import * as nflverse from "./feeds/nflverse";
import * as polymarketUs from "./feeds/polymarketUs";
import * as sdvNba from "./feeds/sdvNba";
import { fixed } from "./format";
import { FetchError, type Source } from "./http";
import type { ResolvedLine } from "./results";
import type { Settings } from "./settings";
import { byCode, findTeams, otherLeague, sameTeam, teamName, type Team } from "./teams";
import { addDays, DAY, dayOf, daysBetween, fmtEt, HOUR, makeDay, MINUTE, now as clockNow, shortDay, weekday, type Day, type Time } from "./time";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const MONTH = String.raw`(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`;
/** Each pattern with the places of its year, month and day. */
const DATES: readonly [RegExp, number, number, number][] = [
  [/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/, 1, 2, 3],
  [/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?\b/, 3, 1, 2],
  [new RegExp(String.raw`\b${MONTH}\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b`, "i"), 3, 1, 2],
  [new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+${MONTH}(?:,?\s+(\d{4}))?\b`, "i"), 3, 2, 1],
];
const RELATIVE = new RegExp(String.raw`\b(today|tonight|tomorrow|mon|tues?|wed|thu|thurs?|fri|sat|sun|${DAYS.join("|")})\b`, "i");
const SPLIT = /\s+(?:at|vs?|versus|against)\.?\s+|\s*@\s*|\s+[-–—]\s+/i;

/** One line as typed. */
export interface Request {
  raw: string;
  sides: [Team[], Team[]];
  /** 'A at B' says who is home. */
  at: boolean;
  date: Day | null;
  notes: string[];
  problem: string;
}

type Resolved = ResolvedLine<Game>;

// -- reading the text ---------------------------------------------------------------------------
interface Found {
  date: Day | null;
  rest: string;
  problem: string;
}

const strip = (text: string) => text.replace(/^[ \-–—,.]+|[ \-–—,.]+$/g, "");

function findDate(text: string, today: Day): Found {
  const without = (m: RegExpExecArray) => (text.slice(0, m.index) + " " + text.slice(m.index + m[0].length)).trim();
  for (const [pattern, y, mo, d] of DATES) {
    const m = pattern.exec(text);
    if (!m) continue;
    const rest = without(m), bad = { date: null, rest, problem: `'${m[0].trim()}' is not a real date` };
    const month = /^\d+$/.test(m[mo]) ? Number(m[mo]) : MONTHS.indexOf(m[mo].slice(0, 3).toLowerCase()) + 1, day = Number(m[d]);
    if (m[y] !== undefined) {
      const year = Number(m[y]), date = makeDay(year < 100 ? year + 2000 : year, month, day);
      return date ? { date, rest, problem: "" } : bad;
    }
    // The nearest occurrence, so 'Jan 3' in December means next month.
    const options = [-1, 0, 1].map((k) => makeDay(Number(today.slice(0, 4)) + k, month, day));
    if (options.includes(null)) return bad;
    const gap = (x: Day) => Math.abs(daysBetween(today, x));
    return { date: (options as Day[]).reduce((best, x) => (gap(x) < gap(best) ? x : best)), rest, problem: "" };
  }
  const m = RELATIVE.exec(text);
  if (!m) return { date: null, rest: text, problem: "" };
  const word = m[1].toLowerCase(), rest = without(m);
  if (word === "today" || word === "tonight") return { date: today, rest, problem: "" };
  if (word === "tomorrow") return { date: addDays(today, 1), rest, problem: "" };
  const want = DAYS.findIndex((name) => name.startsWith(word.slice(0, 3)));
  return { date: addDays(today, (want - weekday(today) + 7) % 7), rest, problem: "" };
}

export function parseLine(line: string, today: Day): Request {
  const raw = line.trim(), found = findDate(raw.replace(/^\s*(?:[-*•·]|\d{1,2}[.)])\s+/, ""), today);     // bullets and list numbers
  const out: Request = { raw, sides: [[], []], at: true, date: found.date, notes: [], problem: found.problem };
  if (out.problem) return out;
  let text = SPLIT.test(found.rest) ? found.rest.replace(/\b(?:on|nfl|nba)\b/gi, " ") : found.rest;
  text = text.replace(/\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?(?:\s*et)?\b/gi, " ");                           // a pasted start time
  text = strip(text.replace(/[(),;|]+/g, " "));
  const parts = text.split(SPLIT).map(strip).filter(Boolean);
  out.at = /\s+at\s+|@/i.test(text);
  if (parts.length !== 2) {
    out.problem = parts.length < 2 ? "Write it as two teams, like 'Commanders at Eagles'" : "More than two teams on one line: put one matchup per line";
    return out;
  }
  const sides: Team[][] = [];
  for (const part of parts) {
    const { teams, note } = findTeams(part);
    if (!teams.length) {
      const league = otherLeague(part);
      out.problem = league ? `'${part}' is ${["MLB", "NHL", "NFL"].includes(league) ? "an" : "a"} ${league} team. This app covers the NFL and NBA` : `No NFL or NBA team matches '${part}'`;
      return out;
    }
    if (note) out.notes.push(note);
    sides.push(teams);
  }
  out.sides = [sides[0], sides[1]];
  if (!pairsOf(out).length) {
    const a = sides[0][0], b = sides[1][0];
    out.problem = sameTeam(a, b) ? `${parts[0]} and ${parts[1]} are the same team` : `${teamName(a)} play in the ${a.league} and ${teamName(b)} play in the ${b.league}`;
  }
  return out;
}

/** Every reading of a line that puts two different teams from one league against each other. */
const pairsOf = (r: Request): [Team, Team][] => r.sides[0].flatMap((a) => r.sides[1].flatMap((b): [Team, Team][] => (a.league === b.league && !sameTeam(a, b) ? [[a, b]] : [])));

export function parseLines(text: string, today: Day = dayOf(clockNow())): Request[] {
  const seen = new Set<string>();
  return text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/).filter((line) => line.trim()).map((line) => {
    const req = parseLine(line, today), key = JSON.stringify([...req.sides.map((s) => s.map(teamName)), req.date]);
    if (!req.problem && seen.has(key)) req.problem = "Same matchup as an earlier line";
    seen.add(key);
    return req;
  });
}

// -- schedules ----------------------------------------------------------------------------------
/** Loads each league's schedule once, falling back to what the exchanges list if it is down. */
export class Schedules {
  readonly status: FeedStatus[] = [];
  /** League -> why its schedule did not load. */
  readonly down = new Map<League, string>();
  private readonly games = new Map<League, Promise<Game[]>>();

  constructor(private readonly client: Source, private readonly settings: Settings) {}

  load(league: League): Promise<Game[]> {
    let out = this.games.get(league);
    if (!out) this.games.set(league, (out = this.read(league)));
    return out;
  }

  private async read(league: League): Promise<Game[]> {
    let rows: Game[];
    try {
      rows = await (league === "NFL" ? this.nfl() : this.nba());
    } catch (err) {
      if (!(err instanceof FetchError)) throw err;
      this.down.set(league, err.reason);
      this.status.push(feedStatus(league === "NFL" ? "NFL schedule (nflverse)" : "NBA schedule (SportsDataverse)", false,
        `${err.reason}. Using the exchanges' own listings to find games`, { url: err.url, used_for: "Teams and start times" }));
      rows = await this.fromVenues(league);
    }
    return rows.sort((a, b) => a.start - b.start);
  }

  private async nfl(): Promise<Game[]> {
    const { games, status } = await nflverse.loadGames(this.client), season = nflverse.currentSeason();
    this.status.push(status);
    return games.filter((r) => r.season >= season).flatMap((r): Game[] => {
      const home = byCode("NFL", r.home_team), away = byCode("NFL", r.away_team);
      if (!home || !away || r.kickoff === null) return [];
      return [{
        league: "NFL", game_id: r.game_id, home, away, start: r.kickoff, neutral: r.location === "Neutral", place: r.stadium ?? "", verified_by: ["nflverse schedule"], notes: [],
        extra: { ...r, final: r.home_score !== null },
      }];
    });
  }

  private async nba(): Promise<Game[]> {
    const rows = await sdvNba.loadSchedule(this.client, [sdvNba.currentSeason()], this.status);
    return rows.flatMap((r): Game[] => {
      const home = byCode("NBA", r.home_abbreviation), away = byCode("NBA", r.away_abbreviation), state = r.status_type_name ?? "";
      if (!home || !away || r.tip === null || r.season_type === 1) return [];
      return [{
        league: "NBA", game_id: r.game_id, home, away, start: r.tip, neutral: r.neutral_site, place: r.venue_full_name ?? "", verified_by: ["SportsDataverse schedule"], notes: [],
        extra: { ...r, final: state.includes("FINAL"), off: state.includes("POSTPONED") || state.includes("CANCEL") },
      }];
    });
  }

  private async fromVenues(league: League): Promise<Game[]> {
    const at = clockNow(), out: Game[] = [], sources: [string, () => Promise<{ home: Team; away: Team; start: Time }[]>][] = [];
    if (this.settings.use_kalshi) sources.push(["Kalshi", () => kalshi.listGames(this.client, league, at, at + 30 * DAY)]);
    if (this.settings.polymarket_venue === "us") sources.push(["Polymarket US", () => polymarketUs.listGames(this.client, league)]);
    for (const [name, call] of sources) {
      const rows = await call().catch((err) => { if (err instanceof FetchError) return []; throw err; });
      for (const r of rows) {
        const same = out.find((g) => sameTeam(g.home, r.home) && sameTeam(g.away, r.away) && Math.abs(g.start - r.start) < 12 * HOUR);
        if (same) same.verified_by.push(name);
        else {
          out.push({
            league, game_id: [league, r.away.code, r.home.code, dayOf(r.start).replace(/-/g, "")].join("-"), home: r.home, away: r.away, start: r.start, neutral: false, place: "",
            verified_by: [name], notes: [`The statistics schedule was unavailable, so this game was found on ${name}`], extra: { final: false, no_stats: true },
          });
        }
      }
    }
    return out;
  }
}

// -- resolving ----------------------------------------------------------------------------------
const gameDay = (g: Game) => shortDay(dayOf(g.start));

/** Exchanges that already list a far-off game. */
async function listedOn(client: Source, settings: Settings, game: Game): Promise<string[]> {
  const checks: [string, () => Promise<unknown>][] = [];
  if (settings.use_kalshi) checks.push(["Kalshi", () => kalshi.findGame(client, game)]);
  if (settings.polymarket_venue === "us") checks.push(["Polymarket US", () => polymarketUs.findGame(client, game)]);
  const found = await Promise.all(checks.map(async ([name, call]) => {
    try { return (await call()) ? [name] : []; } catch (err) { if (err instanceof FetchError) return []; throw err; }
  }));
  return found.flat();
}

/** Find the game(s) a line means. Every outcome carries a specific reason. */
export async function resolve(client: Source, request: Request, schedules: Pick<Schedules, "load" | "down">, settings: Settings, now: Time = clockNow()): Promise<Resolved> {
  const skip = (reason: string, games: Game[] = []): Resolved => ({ line: request.raw, status: "skipped", games, reason });
  if (request.problem) return skip(request.problem);
  const pairs = pairsOf(request), leagues = [...new Set(pairs.map(([a]) => a.league))].sort(), met: Game[] = [];
  for (const league of leagues) {
    const fits = (g: Game) => pairs.some(([a, b]) => (sameTeam(g.home, a) && sameTeam(g.away, b)) || (sameTeam(g.home, b) && sameTeam(g.away, a)));
    met.push(...(await schedules.load(league)).filter(fits));
  }
  const names = pairs.slice(0, 3).map(([a, b]) => `${a.nickname} and ${b.nickname}`).join(" or ");
  if (!met.length) {
    const down = leagues.some((x) => schedules.down.has(x));
    return skip(`The ${names} are not scheduled to meet this season${down ? ". The statistics schedule was unavailable, so only exchange listings were checked" : ""}`);
  }
  const coming = met.filter((g) => g.start > now && !g.extra.final && !g.extra.off);
  if (request.date !== null) {
    const same = met.filter((g) => dayOf(g.start) === request.date);
    if (!same.length) {
      return skip(`No ${names} game on ${shortDay(request.date)}. ${coming.length ? `Their next game is ${fmtEt(coming[0].start)}` : "They have no more games scheduled this season"}`);
    }
    const picked = same.filter((g) => coming.includes(g));
    return picked.length ? finish(request, picked) : skip(gone(same[0]));
  }
  if (!coming.length) {
    const live = met.find((g) => !g.extra.final && g.start <= now && now < g.start + 5 * HOUR);
    if (live) return skip(gone(live));
    const played = met.filter((g) => g.extra.final), n = played.length;
    const count = { 1: "their only", 2: "both", 3: "all three", 4: "all four" }[n] ?? `all ${n}`;
    return skip(`The ${names} have already played ${count} ${n === 1 ? "game" : "games"} this season (${played.map((g) => `${gameDay(g)} in ${g.home.city}`).join(", ")}). No further meeting is scheduled`);
  }
  let soon = coming.filter((g) => g.start <= now + settings.lookahead_days * DAY);
  if (!soon.length) {
    const first = coming[0], where = await listedOn(client, settings, first);
    if (!where.length) {
      return skip(`Their next game is ${fmtEt(first.start)} (${daysBetween(dayOf(now), dayOf(first.start))} days away) and no exchange lists it yet. Try again closer to the game`, [first]);
    }
    first.notes.push(`Listed on ${where.join(" and ")} well ahead of time, so expect thin prices`);
    soon = [first];
  }
  if (request.at && soon.length > 1) {
    // 'A at B' names the home team. Use it when exactly one upcoming game fits.
    const exact = soon.filter((g) => request.sides[0].some((t) => sameTeam(t, g.away)) && request.sides[1].some((t) => sameTeam(t, g.home)));
    if (exact.length === 1) exact[0].notes.push(`They also meet ${soon.filter((g) => g !== exact[0]).map((g) => `${fmtEt(g.start)} (${gameTitle(g)})`).join(", ")}`);
    if (exact.length) soon = exact;
  }
  return finish(request, soon);
}

function gone(game: Game): string {
  const title = gameTitle(game), { home_score: hs, away_score: as } = game.extra;
  if (game.extra.off) return `${title} on ${gameDay(game)} was postponed or cancelled`;
  if (game.extra.final) {
    const score = typeof hs === "number" && typeof as === "number" ? ` (${game.away.nickname} ${fixed(as, 0)}, ${game.home.nickname} ${fixed(hs, 0)})` : "";
    return `${title} on ${gameDay(game)} is already final${score}`;
  }
  return hasStarted(game);
}

export const hasStarted = (game: Game): string => `${gameTitle(game)} started at ${fmtEt(game.start)}. This app only analyzes games before they start`;

function finish(request: Request, games: Game[]): Resolved {
  for (const g of games) {
    for (const note of request.notes) if (!g.notes.includes(note)) g.notes.push(note);
    if (request.at && request.sides[1].some((t) => sameTeam(t, g.away)) && request.sides[0].some((t) => sameTeam(t, g.home))) {
      g.notes.push(`You wrote it the other way round: this one is played at ${g.place || g.home.city}`);
    }
  }
  return games.length === 1 ? { line: request.raw, status: "ready", games, reason: "" } : { line: request.raw, status: "choose", games, reason: `${games.length} games match. Pick one` };
}

/** Read the pasted text and find every game in it. A game named twice is scanned once. */
export async function resolveLines(client: Source, text: string, settings: Settings): Promise<{ resolved: Resolved[]; status: FeedStatus[] }> {
  const schedules = new Schedules(client, settings), resolved: Resolved[] = [], seen = new Map<string, string>();
  for (const req of parseLines(text)) {
    let r = await resolve(client, req, schedules, settings);
    if (r.status === "ready") {
      const id = r.games[0].game_id, first = seen.get(id);
      if (first !== undefined) r = { line: req.raw, status: "skipped", games: [], reason: `Same game as '${first}'` };
      else seen.set(id, req.raw);
    }
    resolved.push(r);
  }
  return { resolved, status: schedules.status };
}

/** Record whether an exchange agrees with the schedule on the start time. */
export function verifyStart(game: Game, venue: string, start: Time | null): void {
  if (start === null) return;
  if (Math.abs(start - game.start) <= 15 * MINUTE) {
    if (!game.verified_by.includes(venue)) game.verified_by.push(venue);
  } else {
    game.notes.push(`${venue} shows a different start time: ${fmtEt(start)}`);
  }
}
