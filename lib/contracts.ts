/**
 * One common language for contracts, so prices are compared only when they settle the same way.
 *
 * Every supported contract is reduced to "value is at least k" for a whole number k, plus a side. "20 or more points"
 * is k=20. "Over 20 points" is k=21. "Over 19.5" is k=20. The opposite side of a contract is its exact complement
 * ("19 or fewer").
 */
import { general, signedGeneral } from "./format";

export type League = "NFL" | "NBA";

export const STATS: Record<string, string> = {
  // NFL players
  receiving_yards: "receiving yards", receptions: "receptions", rushing_yards: "rushing yards", passing_yards: "passing yards",
  passing_tds: "passing touchdowns", touchdowns: "touchdowns (not counting passing)", pass_attempts: "pass attempts", completions: "completions",
  rush_attempts: "rush attempts", interceptions: "interceptions thrown", scrimmage_yards: "rushing + receiving yards",
  // NBA players
  points: "points", rebounds: "rebounds", assists: "assists", threes: "made threes", pra: "points + rebounds + assists",
  double_double: "double-double", triple_double: "triple-double",
};

export type Kind = "winner" | "margin" | "total" | "team_total" | "player";

/** Settlement rules that can make two similar-looking contracts different bets. */
export interface Terms {
  overtime: boolean;
  /** What each side is paid when the game ends level: 'half', or 'n/a' when level games are impossible or irrelevant. */
  tie: "half" | "n/a";
  /**
   * When the player never takes the field: 'fair_price' (stake roughly returned at the venue's last fair price), 'loses'
   * (settles No), 'protected' (fair price, and also refunds if the player leaves at halftime).
   */
  absent: "fair_price" | "loses" | "protected" | "n/a";
  /** Game called off or moved. */
  cancelled: "fair_price" | "half";
  /** Touchdown markets: 'all' non-passing touchdowns, or 'offense' for rushing and receiving only. */
  td_scope: "all" | "offense" | "n/a";
}

export const terms = (over: Partial<Terms> = {}): Terms => ({ overtime: true, tie: "n/a", absent: "n/a", cancelled: "fair_price", td_scope: "n/a", ...over });

export function describeTerms(t: Terms): string[] {
  const out = [t.overtime ? "Overtime counts" : "Overtime does not count"];
  if (t.tie === "half") out.push("A tie pays 50¢ a contract to both sides");
  if (t.absent === "fair_price") out.push("If the player never enters the game it settles at the venue's last fair price");
  else if (t.absent === "loses") out.push("If the player never enters the game it settles No");
  else if (t.absent === "protected") {
    out.push("Protected: settles at the pre-game fair price if the player never enters, or does not play after halftime with the line still uncleared");
  }
  if (t.td_scope === "all") out.push("Return and defensive touchdowns count; passing touchdowns do not");
  else if (t.td_scope === "offense") out.push("Only rushing and receiving touchdowns count");
  out.push(t.cancelled === "fair_price" ? "Moved more than 48 hours or cancelled: settles at the venue's last fair price"
    : "Cancelled with no make-up date: pays 50¢ to both sides");
  return out;
}

/** The statement 'value is at least threshold'. Margin is always home minus away. */
export interface Prop {
  league: League;
  game_id: string;
  kind: Kind;
  threshold: number;
  /** Team code for team_total, player id for player. */
  subject: string;
  stat: string;
  period: string;
}

export const prop = (league: League, game_id: string, kind: Kind, threshold: number, subject = "", stat = "", period = "game"): Prop =>
  ({ league, game_id, kind, threshold, subject, stat, period });

export interface Bet {
  prop: Prop;
  yes: boolean;
  terms: Terms;
}

export const propKey = (p: Prop): string => [p.league, p.game_id, p.kind, p.threshold, p.subject, p.stat, p.period].join("|");

/** Two listings may be price-compared only if this matches exactly. */
export const betKey = (b: Bet): string =>
  [propKey(b.prop), b.yes ? "yes" : "no", b.terms.overtime, b.terms.tie, b.terms.absent, b.terms.cancelled, b.terms.td_scope].join("|");

export const opposite = (b: Bet): Bet => ({ ...b, yes: !b.yes });

/** Display names needed to put a bet into words. */
export interface Names {
  home: string;
  away: string;
  player?: string;
  team?: string;
}

/** The bet in plain words, independent of how a venue titles it. */
export function describe(bet: Bet, names: Names): string {
  const { prop: p, yes } = bet, k = p.threshold, player = names.player ?? "", team = names.team ?? "";
  if (p.kind === "winner") return `${yes ? names.home : names.away} to win`;
  if (p.kind === "margin") {
    const [who, line, need] = yes ? [names.home, 0.5 - k, k] : [names.away, k - 0.5, 1 - k];
    const how = need > 1 ? `win by ${need} or more` : need === 1 ? "win" : need === 0 ? "win or tie" : `win, or lose by ${-need} or fewer`;
    return `${who} ${signedGeneral(line)} (${how})`;
  }
  if (p.kind === "total") {
    return yes ? `Over ${general(k - 0.5)} total points (${k} or more)` : `Under ${general(k - 0.5)} total points (${k - 1} or fewer)`;
  }
  if (p.kind === "team_total") {
    return yes ? `${team} over ${general(k - 0.5)} points (${k} or more)` : `${team} under ${general(k - 0.5)} points (${k - 1} or fewer)`;
  }
  const stat = STATS[p.stat] ?? p.stat;
  if (p.stat === "double_double" || p.stat === "triple_double") return `${player} ${yes ? "to record" : "not to record"} a ${stat}`;
  if (yes) return `${player}: ${k} or more ${stat}`;
  return k === 1 ? `${player}: no ${stat}` : `${player}: ${k - 1} or fewer ${stat}`;
}

// -- reading thresholds -------------------------------------------------------------------------
const NUM = String.raw`(-?\d+(?:\.\d+)?)`;
const AT_LEAST = [new RegExp(String.raw`\bat least ` + NUM, "gi"), new RegExp(NUM + String.raw`\s*(?:\+|or more\b|or greater\b|or higher\b)`, "gi")];
const OVER = new RegExp(String.raw`\b(?:over|more than|above|greater than|exceeds?)\s+` + NUM, "gi");
const AT_MOST = new RegExp(NUM + String.raw`\s*(?:or fewer\b|or less\b|or under\b|or lower\b)`, "gi");
const UNDER = new RegExp(String.raw`\b(?:under|fewer than|less than|below)\s+` + NUM, "gi");

/**
 * Read a line out of words. Gives ['ge', k] for 'k or more' or ['le', k] for 'k or fewer'.
 *
 * Rules often state both sides ("more than 99.5 ... 99.5 or fewer"), so the first phrase wins: venues describe the
 * Yes/Over side first.
 */
export function thresholdFromText(text: string | null | undefined): ["ge" | "le", number] | null {
  const found: [number, "ge" | "le", number][] = [];
  const scan = (pattern: RegExp, way: "ge" | "le", read: (x: number) => number) => {
    for (const m of (text ?? "").matchAll(pattern)) found.push([m.index, way, read(Number(m[1]))]);
  };
  for (const pattern of AT_LEAST) scan(pattern, "ge", Math.ceil);
  scan(AT_MOST, "le", Math.floor);
  scan(OVER, "ge", (x) => Math.floor(x) + 1);
  scan(UNDER, "le", (x) => Math.ceil(x) - 1);
  if (!found.length) return null;
  found.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || a[2] - b[2]);
  return [found[0][1], found[0][2] + 0];
}

/** Kalshi's strike fields as the smallest whole number that wins. */
export function thresholdFromStrike(type: string | null | undefined, floor: number | string | null | undefined): number | null {
  if (floor === null || floor === undefined) return null;
  if (type === "greater") return Math.floor(Number(floor)) + 1;
  if (type === "greater_or_equal") return Math.ceil(Number(floor));
  return null;
}

/** Why two bets must not be price-compared. An empty list means they settle the same way. */
export function mismatchReasons(a: Bet, b: Bet): string[] {
  const pa = a.prop, pb = b.prop, ta = a.terms, tb = b.terms;
  if (pa.league !== pb.league || pa.game_id !== pb.game_id) return ["Different games"];
  if (pa.kind !== pb.kind || pa.subject !== pb.subject || pa.stat !== pb.stat) return ["Different markets"];
  const out: string[] = [];
  if (pa.threshold !== pb.threshold) out.push(`Different line: ${pa.threshold} or more vs ${pb.threshold} or more`);
  if (pa.period !== pb.period) out.push(`Different period: ${pa.period} vs ${pb.period}`);
  if (a.yes !== b.yes) out.push("Opposite sides");
  if (ta.overtime !== tb.overtime) out.push("Only one of them counts overtime");
  if (ta.tie !== tb.tie) out.push("They pay differently if the game is tied");
  if (ta.absent !== tb.absent) {
    const words = { fair_price: "settles at a fair price", loses: "settles No", protected: "is refunded, even after leaving at halftime", "n/a": "has no player rule" };
    out.push(`If the player sits, one ${words[ta.absent]} and the other ${words[tb.absent]}`);
  }
  if (ta.cancelled !== tb.cancelled) out.push("They pay differently if the game is called off");
  if (ta.td_scope !== tb.td_scope) out.push("Only one of them counts return and defensive touchdowns");
  return out;
}
