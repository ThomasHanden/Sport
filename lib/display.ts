/** Number formats and the sentences around the results, shared by the page and the command line. */
import type { League } from "./contracts";
import { VENUES, type Venue } from "./feeds/base";
import { feeds, type Scan } from "./flow";
import { commas, fixed, join, signed } from "./format";
import type { CalibrationRecord, PriceRecord } from "./models/common";
import { bestPrice, hingesOn, shown, type Outcome, type PickData, type QuoteData, type ResolvedLine, type Scenario } from "./results";
import { ageText, fmtEt } from "./time";

/** 0.465 -> '46.5¢' */
export function cents(x: number | null, sign = false): string {
  if (x === null) return "none";
  const text = sign ? signed(100 * x, 1) : fixed(100 * x, 1);
  return (text.endsWith(".0") ? text.slice(0, -2) : text) + "¢";
}
/** The same for a column, where the decimal points should line up: '49.0¢'. Empty when there is no number. */
export const centsCell = (x: number | null): string => (x === null ? "" : `${fixed(100 * x, 1)}¢`);
export const pct = (x: number | null | undefined, digits = 0): string => (x === null || x === undefined ? "none" : `${fixed(100 * x, digits)}%`);
export const dollars = (x: number): string => `${x < 0 ? "-" : ""}$${commas(Math.abs(x), 2)}`;
export const quotedAt = (q: Pick<QuoteData, "fetchedAt"> | null | undefined): string => (q ? `${fmtEt(q.fetchedAt, { date: false, seconds: true })} (${ageText(q.fetchedAt)})` : "no quote");
/** A sentence with exactly one full stop, whether or not it came with one. */
export const ended = (text: string): string => text.replace(/\.+$/, "") + ".";
/** 'no bets', '1 bet', '2 bets' */
export const count = (n: number, word: string): string => `${n || "no"} ${word}${n === 1 ? "" : "s"}`;

/** Opportunity columns that are shares, not counts. */
const SHARES = new Set(["Snaps", "Target share", "Carry share"]);
export const opportunity = (column: string, value: number | null | undefined, digits: number): string =>
  (value === null || value === undefined || Number.isNaN(value) ? "" : SHARES.has(column) ? pct(value) : fixed(value, digits));

const VERDICTS: Record<string, string> = { Buy: "clears the price", "Too thin": "clears the price, but too few contracts" };
export const verdict = ({ label }: Pick<Outcome, "label">): string => VERDICTS[label] ?? "pass";

// -- past results -------------------------------------------------------------------------------
type Gap = { above: number; upto: number } & PriceRecord;

/** How past picks did when the model was this far above the price. */
export const gapRecord = (calib: CalibrationRecord, league: League, gap: number): Gap | null => calib.price_test?.[league]?.gaps.find((g) => g.above < gap && gap <= g.upto) ?? null;

export function gapSize({ above, upto }: Pick<Gap, "above" | "upto">): string {
  if (upto >= 1) return `more than ${fixed(100 * above, 0)} points`;
  return above <= 0 ? `up to ${fixed(100 * upto, 0)} points` : `${fixed(100 * above, 0)} to ${fixed(100 * upto, 0)} points`;
}
export const gapText = (league: League, r: Gap): string =>
  `${league} picks where the model was ${gapSize(r)} above break-even won ${pct(r.won, 1)} and needed ${pct(r.needed, 1)} (${commas(r.picks)} picks)`;

/** How the same rule did on past games at real exchange prices. */
export function pastLeads(calib: CalibrationRecord, leagues: Iterable<League>): string {
  const rows = [...new Set(leagues)].sort().reverse().flatMap((league) => {
    const t = calib.price_test?.[league];
    return t ? [{ league, ...t.picks }] : [];
  });
  if (!rows.length) return "";
  const beat = rows.some((r) => r.won - r.needed > 1.64 * r.se);
  const results = rows.map((r) => `${r.league} picks won ${pct(r.won, 1)} and needed ${pct(r.needed, 1)} to break even (${commas(r.picks)} picks)`);
  return `On past games at real Kalshi prices, this rule ${beat ? "has had mixed results" : "has not beaten the market"}: ${results.join("; ")}.`;
}

/** Why some leads were set aside, with what happened to past ones like them. */
export function setAside(calib: CalibrationRecord, leagues: Iterable<League>, maxGap: number): string {
  const past = [...new Set(leagues)].sort().flatMap((league) => {
    const r = gapRecord(calib, league, 1);
    return r ? [`${gapText(league, r)}.`] : [];
  });
  return `The model puts these more than ${fixed(100 * maxGap, 0)} points above break-even. A gap that size has usually meant the model was missing something${past.length ? `. ${past.join(" ")}` : "."}`;
}

// -- one scan -----------------------------------------------------------------------------------
/** Why there is nothing to buy. */
export function nothingText(scan: Scan): string {
  const { leads, far } = shown(scan.games), n = leads.length + far.length, edge = cents(scan.settings.min_edge);
  if (!n) return `Nothing on offer beats its price by ${edge} at the low end of the range.`;
  return `${n === 1 ? `One bet beats its price by ${edge}` : `${n} bets beat their prices by ${edge}`} on the model's numbers, but nothing besides the model supports ${n === 1 ? "it" : "them"}.`;
}

export interface Problem {
  name: string;
  games: string[];
  detail: string;
}
/** Feeds that failed or fell back to an old copy, with the games they affect. */
export function problems(scan: Scan): Problem[] {
  const out = new Map<string, Problem>();
  const lists = [...scan.games.map((g) => ({ title: g.game.title, rows: g.status })), { title: "", rows: feeds(scan) }];
  for (const { title, rows } of lists) {
    for (const s of rows) {
      if ((s.ok && !s.stale) || s.name.startsWith("Sportsbook odds (The Odds API)")) continue;
      const key = `${s.name}|${s.detail}`, have = out.get(key) ?? { name: s.name, games: [], detail: s.detail };
      out.set(key, have);
      if (title && !have.games.includes(title)) have.games.push(title);
    }
  }
  return [...out.values()];
}
export const problemText = ({ games, detail }: Problem): string => `${games.length ? ` for ${join(games)}` : ""}: ${ended(detail)}`;

export interface MatchupLine {
  state: "found" | "skipped" | "failed" | "waiting";
  /** Shown in bold, with `text` right after it. */
  name: string;
  text: string;
  /** Bold, at the end. */
  alert: string;
}

/** One line for every matchup typed in: what was found, or why it was skipped. */
export function matchupLine(scan: Scan, r: ResolvedLine): MatchupLine {
  if (r.status !== "ready") return { state: "skipped", name: r.line, text: ` skipped. ${ended(r.reason)}`, alert: "" };
  const [game] = r.games, g = scan.games.find((x) => x.game.game_id === game.game_id), why = scan.failed[game.game_id];
  if (!g) {
    if (why === undefined && !scan.done) return { state: "waiting", name: game.title, text: `, ${fmtEt(game.start)}.`, alert: "" };
    return { state: "failed", name: r.line, text: ` was not scanned.${why ? ` ${ended(why)}` : ""}`, alert: "" };
  }
  const { singles, leads, far } = shown(scan.games), mine = (rows: { game: unknown; pick: PickData }[]) => rows.filter((x) => x.game === g).map((x) => x.pick);
  const bets = mine(singles), likes = mine(leads), aside = mine(far).length;
  const bits = Object.entries(g.listed).map(([venue, n]) => `${VENUES[venue as Venue]} ${commas(n)} market${n === 1 ? "" : "s"}`);
  bits.push(g.error ? `no forecast: ${g.error.replace(/\.+$/, "")}` : `${count(bets.length, "bet")} and ${count(likes.length, "model lead")}${aside ? `, ${aside} more set aside` : ""}`);
  return { state: "found", name: g.game.title, text: `, ${fmtEt(g.game.start)}. ${bits.join("; ")}.${quietText([...g.unlisted, ...g.uncertain])}`, alert: needsText([...bets, ...likes]) };
}

/** Players whose props are paused or missing, which can be the first sign of news. */
function quietText(doubts: readonly { name: string; props: string }[]): string {
  const quiet = doubts.filter((u) => u.props), names = (props: string) => quiet.filter((u) => u.props === props).map((u) => u.name);
  const paused = names("paused on Kalshi"), none = names("not listed"), said: string[] = [];
  if (!quiet.length) return "";
  if (paused.length) said.push(`Kalshi has paused props for ${join(paused)}`);
  if (none.length) said.push(`No props are listed for ${join(none, "or")}`);
  return ` ${said.join(". ")}. Check the news, then use Lineup changes below if ${quiet.length === 1 ? "that player" : "anyone"} is out.`;
}

/** Says when several picks rest on the same doubtful player. */
function needsText(picks: readonly PickData[]): string {
  const needs = new Map<string, number>();
  for (const s of picks.flatMap(hingesOn)) if (s.active.p > s.out.p) needs.set(s.name, (needs.get(s.name) ?? 0) + 1);
  const [name, n] = [...needs].reduce((a, b) => (b[1] > a[1] ? b : a), ["", 0]);
  if (n < 2) return "";
  const which = n < picks.length ? `${n} of the ${picks.length} picks below` : n === 2 ? "Both picks below" : `All ${n} picks below`;
  return `${which} clear the price only if ${name} plays.`;
}

/** What a bet comes to with a doubtful player and without. */
export const hinge = (s: Scenario): string => `With ${s.name}: ${verdict(s.active)} (${pct(s.active.p)}). Without: ${verdict(s.out)} (${pct(s.out.p)}).`;

/** 'Quoted 8:15:02 PM ET (12s ago). 100 contracts cost $46.50, including $1.74 in fees.' */
export function quoteLine(p: PickData): string {
  const { listing, evaluation: ev } = bestPrice(p);
  return `Quoted ${quotedAt(listing.quote)}. ${commas(ev.qty)} contracts cost ${dollars((ev.allIn ?? 0) * ev.qty)}, including ${dollars(ev.fee ?? 0)} in fees.`;
}
