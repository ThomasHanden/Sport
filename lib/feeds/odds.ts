/**
 * Sportsbook benchmarks, with the bookmaker margin removed.
 *
 * Two sources: the closing-style lines in the nflverse schedule (NFL, no key), and The Odds API when the ODDS_API_KEY
 * environment variable is set. Neither is ever an input to the forecast.
 */
import { prop as makeProp, propKey, type Prop } from "../contracts";
import { general, signed, signedGeneral } from "../format";
import { FetchError, jsonBody, type Source } from "../http";
import { median } from "../numeric";
import { devig } from "../pricing";
import { findTeams, sameTeam } from "../teams";
import { HOUR, parseIso, type Time } from "../time";
import { feedStatus, type FeedStatus, type Game, type PlayerResolver } from "./base";

const URL = "https://api.the-odds-api.com/v4/sports", SPORT = { NFL: "americanfootball_nfl", NBA: "basketball_nba" };
const PROP_MARKETS: Record<"NFL" | "NBA", Record<string, string>> = {
  NFL: {
    player_reception_yds: "receiving_yards", player_receptions: "receptions", player_rush_yds: "rushing_yards", player_pass_yds: "passing_yards", player_pass_tds: "passing_tds",
    player_pass_attempts: "pass_attempts", player_pass_completions: "completions", player_rush_attempts: "rush_attempts",
  },
  NBA: { player_points: "points", player_rebounds: "rebounds", player_assists: "assists", player_threes: "threes", player_points_rebounds_assists: "pra" },
};

/** Optional. Read from the environment only, so it is never in the code, on disk or in the browser. */
const oddsApiKey = (): string => (process.env.ODDS_API_KEY ?? "").trim();

/** Fair chance that 'value is at least threshold', from sportsbook odds with the margin removed. */
export interface Benchmark {
  prop: Prop;
  prob: number;
  source: string;
  line: string;
  books: number;
  as_of: Time | null;
}

const half = (x: number) => Math.abs(x % 1) === 0.5;

/** NFL moneyline, spread and total from the nflverse schedule file. */
export function fromSchedule(game: Game, as_of: Time | null): { marks: Benchmark[]; notes: string[] } {
  const marks: Benchmark[] = [], notes: string[] = [], source = "Sportsbook line in the nflverse schedule", home = game.home.nickname;
  const num = (k: string) => { const v = game.extra[k]; return typeof v === "number" && !Number.isNaN(v) ? v : null; };
  const add = (kind: "winner" | "margin" | "total", k: number, prob: number, line: string) =>
    marks.push({ prop: makeProp(game.league, game.game_id, kind, k), prob, source, line, books: 1, as_of });
  const mlH = num("home_moneyline"), mlA = num("away_moneyline");
  if (mlH && mlA) add("winner", 1, devig(mlH, mlA), `${home} ${signed(mlH, 0)} / ${game.away.nickname} ${signed(mlA, 0)}`);
  // spread_line is positive when the home team is favored
  for (const [name, line, a, b] of [["spread", num("spread_line"), num("home_spread_odds"), num("away_spread_odds")], ["total", num("total_line"), num("over_odds"), num("under_odds")]] as const) {
    if (line === null) continue;
    if (Number.isInteger(line)) {
      notes.push(`The sportsbook ${name} is a whole number (${general(line)}), which refunds on a push. No exchange contract settles that way, so it is not used as a direct match.`);
      continue;
    }
    const text = name === "spread" ? `${home} ${signedGeneral(-line)}` : `Over ${general(line)}`, odds = a && b ? ` (${signed(a, 0)} / ${signed(b, 0)})` : "";
    add(name === "spread" ? "margin" : "total", Math.floor(line) + 1, a && b ? devig(a, b) : 0.5, text + odds);
  }
  return { marks, notes };
}

interface Outcome {
  name: string;
  description?: string;
  price: number;
  point?: number;
}

/** Median no-margin probability across books for each half-point line. */
export function parseOddsEvent(event: { bookmakers?: { last_update?: string; markets?: { key: string; last_update?: string; outcomes?: Outcome[] }[] }[] }, game: Game, resolve: PlayerResolver): Benchmark[] {
  const found = new Map<string, { prop: Prop; probs: number[]; times: Time[]; line: string }>(), { league, game_id } = game;
  const add = (prop: Prop, prob: number, stamp: string | undefined, line: string) => {
    const got = found.get(propKey(prop)) ?? { prop, probs: [], times: [], line }, at = parseIso(stamp);
    got.probs.push(prob);
    if (at !== null) got.times.push(at);
    got.line = line;
    found.set(propKey(prop), got);
  };
  for (const book of event.bookmakers ?? []) {
    for (const m of book.markets ?? []) {
      const rows = m.outcomes ?? [], stamp = m.last_update || book.last_update, byTeam = new Map<string, Outcome>();
      for (const o of rows) {
        const teams = findTeams(o.name ?? "").teams.filter((t) => t.league === league);
        if (teams.length === 1) byTeam.set(teams[0].code, o);
      }
      const h = byTeam.get(game.home.code), a = byTeam.get(game.away.code);
      if (m.key === "h2h" && h && a) add(makeProp(league, game_id, "winner", 1), devig(h.price, a.price), stamp, "Moneyline");
      else if (m.key === "spreads" && h && a && h.point !== undefined && h.point !== null && half(Number(h.point))) {
        add(makeProp(league, game_id, "margin", Math.floor(-Number(h.point)) + 1), devig(h.price, a.price), stamp, `${game.home.nickname} ${signedGeneral(Number(h.point))}`);
      } else if (m.key === "totals" || m.key in PROP_MARKETS[league]) {
        const pairs = new Map<string, { who: string; point: number; Over?: number; Under?: number }>();
        for (const o of rows) {
          if (o.point === undefined || o.point === null || !half(Number(o.point))) continue;
          const who = o.description ?? "", point = Number(o.point), pair = pairs.get(`${who}|${point}`) ?? { who, point };
          if (o.name === "Over" || o.name === "Under") pair[o.name] = o.price;
          pairs.set(`${who}|${point}`, pair);
        }
        for (const { who, point, Over, Under } of pairs.values()) {
          if (Over === undefined || Under === undefined) continue;
          const k = Math.floor(point) + 1;
          const prop = m.key === "totals" ? makeProp(league, game_id, "total", k) : makeProp(league, game_id, "player", k, resolve(who, ""), PROP_MARKETS[league][m.key]);
          add(prop, devig(Over, Under), stamp, `${who} Over ${general(point)}`.trim());
        }
      }
    }
  }
  return [...found.values()].map((x) => ({ prop: x.prop, prob: median(x.probs), source: "The Odds API", line: x.line, books: x.probs.length, as_of: x.times.length ? Math.max(...x.times) : null }));
}

export async function fromOddsApi(client: Source, game: Game, resolve: PlayerResolver): Promise<{ marks: Benchmark[]; status: FeedStatus }> {
  const name = "Sportsbook odds (The Odds API)", used_for = "Benchmark only, never an input to the forecast", apiKey = oddsApiKey();
  const missing = (why: string, url = URL) => ({ marks: [], status: feedStatus(name, false, why, { url, used_for }) });
  if (!apiKey) return missing("Optional: set ODDS_API_KEY to add spreads, totals and player-prop benchmarks", "https://the-odds-api.com");
  const sport = SPORT[game.league];
  try {
    const events: { id: string; home_team?: string; away_team?: string; commence_time?: string }[] = jsonBody(await client.getJson(`${URL}/${sport}/events`, { params: { apiKey }, maxAge: 900 }));
    const hit = events.filter((ev) => {
      const teams = [ev.home_team, ev.away_team].flatMap((n) => findTeams(n ?? "").teams.filter((t) => t.league === game.league)), when = parseIso(ev.commence_time);
      const both = [game.home, game.away].every((x) => teams.some((t) => sameTeam(t, x))) && teams.every((t) => sameTeam(t, game.home) || sameTeam(t, game.away));
      return both && when !== null && Math.abs(when - game.start) < 36 * HOUR;
    }).at(-1);
    if (!hit) return missing("This game is not listed");
    const got = await client.getJson(`${URL}/${sport}/events/${hit.id}/odds`, {
      params: { apiKey, regions: "us", oddsFormat: "american", markets: ["h2h", "spreads", "totals", ...Object.keys(PROP_MARKETS[game.league])].join(",") }, maxAge: 300,
    });
    const marks = parseOddsEvent(jsonBody(got), game, resolve);
    return { marks, status: feedStatus(name, true, `${marks.length} de-vigged lines`, { url: got.url, fetched_at: got.fetchedAt, used_for }) };
  } catch (err) {
    if (err instanceof FetchError) return missing(err.status === 401 || err.status === 403 ? "Key rejected" : err.reason);
    throw err;
  }
}
