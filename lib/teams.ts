/** NFL and NBA team registry and free-text team matching. */
import type { League } from "./contracts";

export interface Team {
  league: League;
  /** nflverse code for NFL, SportsDataverse abbreviation for NBA. */
  code: string;
  city: string;
  nickname: string;
  /** Stadium location, NFL only, for the weather. */
  lat: number | null;
  lon: number | null;
}

export const teamName = (t: Team): string => `${t.city} ${t.nickname}`;
export const teamKey = (t: Team): string => `${t.league}:${t.code}`;
export const sameTeam = (a: Team | null | undefined, b: Team | null | undefined): boolean => !!a && !!b && teamKey(a) === teamKey(b);

// League, code, city, nickname, other names, latitude, longitude.
const ROWS: [League, string, string, string, string, number?, number?][] = [
  ["NFL", "ARI", "Arizona", "Cardinals", "cards|arz", 33.5276, -112.2626],
  ["NFL", "ATL", "Atlanta", "Falcons", "", 33.7554, -84.4009],
  ["NFL", "BAL", "Baltimore", "Ravens", "blt", 39.278, -76.6227],
  ["NFL", "BUF", "Buffalo", "Bills", "", 42.7738, -78.787],
  ["NFL", "CAR", "Carolina", "Panthers", "", 35.2258, -80.8528],
  ["NFL", "CHI", "Chicago", "Bears", "", 41.8623, -87.6167],
  ["NFL", "CIN", "Cincinnati", "Bengals", "cincy", 39.0955, -84.5161],
  ["NFL", "CLE", "Cleveland", "Browns", "clv", 41.5061, -81.6995],
  ["NFL", "DAL", "Dallas", "Cowboys", "", 32.7473, -97.0945],
  ["NFL", "DEN", "Denver", "Broncos", "", 39.7439, -105.0201],
  ["NFL", "DET", "Detroit", "Lions", "", 42.34, -83.0456],
  ["NFL", "GB", "Green Bay", "Packers", "gnb|pack", 44.5013, -88.0622],
  ["NFL", "HOU", "Houston", "Texans", "hst", 29.6847, -95.4107],
  ["NFL", "IND", "Indianapolis", "Colts", "indy", 39.7601, -86.1639],
  ["NFL", "JAX", "Jacksonville", "Jaguars", "jac|jags", 30.3239, -81.6373],
  ["NFL", "KC", "Kansas City", "Chiefs", "kan", 39.0489, -94.4839],
  ["NFL", "LV", "Las Vegas", "Raiders", "oak|vegas", 36.0909, -115.1833],
  ["NFL", "LAC", "Los Angeles", "Chargers", "la chargers|bolts", 33.9535, -118.3392],
  ["NFL", "LA", "Los Angeles", "Rams", "lar|la rams", 33.9535, -118.3392],
  ["NFL", "MIA", "Miami", "Dolphins", "fins", 25.958, -80.2389],
  ["NFL", "MIN", "Minnesota", "Vikings", "vikes", 44.9738, -93.2577],
  ["NFL", "NE", "New England", "Patriots", "nwe|pats", 42.0909, -71.2643],
  ["NFL", "NO", "New Orleans", "Saints", "nor|nola|nola saints", 29.9511, -90.0812],
  ["NFL", "NYG", "New York", "Giants", "ny giants|g-men", 40.8135, -74.0745],
  ["NFL", "NYJ", "New York", "Jets", "ny jets", 40.8135, -74.0745],
  ["NFL", "PHI", "Philadelphia", "Eagles", "philly|birds", 39.9008, -75.1675],
  ["NFL", "PIT", "Pittsburgh", "Steelers", "", 40.4468, -80.0158],
  ["NFL", "SEA", "Seattle", "Seahawks", "hawks seattle", 47.5952, -122.3316],
  ["NFL", "SF", "San Francisco", "49ers", "sfo|niners|forty niners|san fran", 37.403, -121.97],
  ["NFL", "TB", "Tampa Bay", "Buccaneers", "tam|bucs|tampa", 27.9759, -82.5033],
  ["NFL", "TEN", "Tennessee", "Titans", "", 36.1665, -86.7713],
  ["NFL", "WAS", "Washington", "Commanders", "wsh|commies|football team", 38.9077, -76.8645],
  ["NBA", "ATL", "Atlanta", "Hawks", ""],
  ["NBA", "BKN", "Brooklyn", "Nets", "brk"],
  ["NBA", "BOS", "Boston", "Celtics", "celts"],
  ["NBA", "CHA", "Charlotte", "Hornets", "cho"],
  ["NBA", "CHI", "Chicago", "Bulls", ""],
  ["NBA", "CLE", "Cleveland", "Cavaliers", "cavs"],
  ["NBA", "DAL", "Dallas", "Mavericks", "mavs"],
  ["NBA", "DEN", "Denver", "Nuggets", "nugs"],
  ["NBA", "DET", "Detroit", "Pistons", ""],
  ["NBA", "GS", "Golden State", "Warriors", "gsw|dubs"],
  ["NBA", "HOU", "Houston", "Rockets", ""],
  ["NBA", "IND", "Indiana", "Pacers", ""],
  ["NBA", "LAC", "Los Angeles", "Clippers", "la clippers|clips"],
  ["NBA", "LAL", "Los Angeles", "Lakers", "la lakers"],
  ["NBA", "MEM", "Memphis", "Grizzlies", "grizz"],
  ["NBA", "MIA", "Miami", "Heat", ""],
  ["NBA", "MIL", "Milwaukee", "Bucks", ""],
  ["NBA", "MIN", "Minnesota", "Timberwolves", "wolves|t-wolves|twolves"],
  ["NBA", "NO", "New Orleans", "Pelicans", "nop|pels"],
  ["NBA", "NY", "New York", "Knicks", "nyk|ny knicks"],
  ["NBA", "OKC", "Oklahoma City", "Thunder", ""],
  ["NBA", "ORL", "Orlando", "Magic", ""],
  ["NBA", "PHI", "Philadelphia", "76ers", "sixers|philly|seventy sixers"],
  ["NBA", "PHX", "Phoenix", "Suns", "pho"],
  ["NBA", "POR", "Portland", "Trail Blazers", "blazers"],
  ["NBA", "SAC", "Sacramento", "Kings", ""],
  ["NBA", "SA", "San Antonio", "Spurs", "sas"],
  ["NBA", "TOR", "Toronto", "Raptors", "raps"],
  ["NBA", "UTAH", "Utah", "Jazz", "uta"],
  ["NBA", "WSH", "Washington", "Wizards", "was|wiz"],
];
const ALIASES = new Map<string, string[]>();
export const TEAMS: Team[] = ROWS.map(([league, code, city, nickname, aliases, lat = null, lon = null]) => {
  const team = { league, code, city, nickname, lat, lon };
  ALIASES.set(teamKey(team), aliases ? aliases.split("|") : []);
  return team;
});

const BY_KEY = new Map(TEAMS.map((t) => [teamKey(t), t]));

/** Teams recognised only so the skip reason can be specific. */
const OTHER_LEAGUES: Record<string, string> = {
  MLB: "yankees|red sox|dodgers|mets|cubs|white sox|astros|braves|phillies|padres|brewers|guardians|twins|royals|tigers|orioles|rays|blue jays|mariners|athletics|angels|nationals|marlins|pirates|reds|rockies|diamondbacks|dbacks",
  NHL: "bruins|sabres|red wings|canadiens|senators|lightning|maple leafs|leafs|hurricanes|blue jackets|devils|islanders|rangers|flyers|penguins|capitals|caps|blackhawks|avalanche|stars|wild|predators|blues|ducks|flames|oilers|sharks|kraken|canucks|golden knights|mammoth",
  WNBA: "aces|liberty|lynx|storm|sun|mercury|sky|fever|dream|sparks|mystics|valkyries",
};

/** Lowercase, drop accents and punctuation, collapse spaces. */
export function normalize(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKD").replace(/\p{Mn}/gu, "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

const INDEX = new Map<string, Team[]>();
for (const team of TEAMS) {
  const names = [team.code, team.city, team.nickname, teamName(team), ...ALIASES.get(teamKey(team))!];
  if (team.city === "Los Angeles") names.push("LA", "L.A.", "LA " + team.nickname, "L.A. " + team.nickname);
  if (team.city === "New York") names.push("NY", "NY " + team.nickname);
  for (const name of names) {
    const key = normalize(name), bucket = INDEX.get(key) ?? [];
    if (!bucket.includes(team)) bucket.push(team);
    INDEX.set(key, bucket);
  }
}

export function otherLeague(text: string): string | null {
  const words = normalize(text);
  for (const [league, names] of Object.entries(OTHER_LEAGUES)) {
    for (const name of names.split("|")) if (words === name || words.endsWith(" " + name)) return league;
  }
  return null;
}

/** Teams a piece of text could mean, plus a note if the spelling was corrected. */
export function findTeams(text: string): { teams: Team[]; note: string | null } {
  const key = normalize(text);
  const exact = INDEX.get(key);
  if (exact) return { teams: [...exact], note: null };
  // 'the Eagles', '(8-5) Eagles', 'Eagles -3'
  const trimmed = key.replace(/^(the|no \d+|\d+) /, "").replace(/( ml| \d+)+$/, "");
  const close = INDEX.get(trimmed);
  if (close) return { teams: [...close], note: null };
  // A nickname inside a longer phrase beats a fuzzy guess.
  for (const team of TEAMS) {
    const nick = normalize(team.nickname);
    if (key.endsWith(" " + nick) || key.startsWith(nick + " ")) return { teams: TEAMS.filter((t) => normalize(t.nickname) === nick), note: null };
  }
  if (otherLeague(text)) return { teams: [], note: null };
  if (key.length >= 4) {
    const guess = closestMatch(key, [...INDEX.keys()].filter((k) => k.length >= 4), 0.82);
    if (guess) {
      const teams = INDEX.get(guess)!;
      return { teams: [...teams], note: `Read '${text.trim()}' as ${teams.map(teamName).join(" / ")}` };
    }
  }
  return { teams: [], note: null };
}

export const byCode = (league: League, code: string): Team | null => BY_KEY.get(`${league}:${code}`) ?? null;

/** Match a venue's team label ('NOLA Saints', 'LA Clippers') by its nickname. */
export function byNickname(league: League, text: string | null | undefined): Team | null {
  const words = normalize(text);
  const hits = TEAMS.filter((t) => t.league === league && (words === normalize(t.nickname) || words.endsWith(" " + normalize(t.nickname))));
  return hits.length === 1 ? hits[0] : null;
}

// -- close spellings ----------------------------------------------------------------------------
/** How alike two words are, from 0 to 1: Python's difflib.SequenceMatcher ratio. */
export function similarity(a: string, b: string): number {
  const matched = (alo: number, ahi: number, blo: number, bhi: number): number => {
    let bestI = alo, bestJ = blo, size = 0, run = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      for (let j = blo; j < bhi; j++) {
        if (a[i] !== b[j]) continue;
        const k = (run.get(j - 1) ?? 0) + 1;
        next.set(j, k);
        if (k > size) { bestI = i - k + 1; bestJ = j - k + 1; size = k; }
      }
      run = next;
    }
    return size ? size + matched(alo, bestI, blo, bestJ) + matched(bestI + size, ahi, bestJ + size, bhi) : 0;
  };
  return a.length + b.length ? (2 * matched(0, a.length, 0, b.length)) / (a.length + b.length) : 1;
}

function closestMatch(word: string, options: string[], cutoff: number): string | null {
  let best: string | null = null, top = cutoff;
  for (const x of options) {
    const score = similarity(x, word);
    if (score > top || (score === top && (best === null || x > best))) { best = x; top = score; }
  }
  return best;
}

// -- player names -------------------------------------------------------------------------------
/** Name key that survives accents, punctuation and suffixes: 'Luka Dončić' becomes 'luka doncic'. */
export function playerKey(name: string): string {
  return normalize(String(name).replace(/\./g, "").replace(/-/g, " ")).replace(/\s+(jr|sr|ii|iii|iv|v)$/, "");
}

const NICK: Record<string, string> = {
  cam: "cameron", josh: "joshua", mike: "michael", matt: "matthew", chris: "christopher", nic: "nicolas", nick: "nicholas", rob: "robert",
  bob: "robert", bobby: "robert", will: "william", bill: "william", alex: "alexander", ben: "benjamin", dan: "daniel", danny: "daniel",
  dave: "david", ed: "edward", greg: "gregory", jake: "jacob", joe: "joseph", jon: "jonathan", ken: "kenneth", kenny: "kenneth",
  pat: "patrick", sam: "samuel", steve: "steven", tom: "thomas", tony: "anthony", zach: "zachary", zack: "zachary", gabe: "gabriel",
  tim: "timothy", vince: "vincent", jeff: "jeffrey", drew: "andrew", andy: "andrew", marv: "marvin", herb: "herbert", ron: "ronald",
  ronnie: "ronald", russ: "russell", dom: "dominick", cj: "c j", hollywood: "marquise",
};

/** Find a name in {player key: player id}. Exact key first, then one unambiguous close match. */
export function matchPlayer(name: string, roster: Map<string, string>): string | null {
  const key = playerKey(name);
  const exact = roster.get(key);
  if (exact !== undefined) return exact;
  const squash = key.replace(/ /g, "");
  let squashed: string | undefined;
  for (const [k, id] of roster) if (k.replace(/ /g, "") === squash) squashed = id;
  if (squashed !== undefined) return squashed;
  const parts = key.split(" ");
  if (parts.length < 2) return null;
  const first = parts[0], last = parts.slice(1).join(" "), full = NICK[first] ?? first, hits = new Set<string>();
  for (const [k, id] of roster) {
    const bits = k.split(" ");
    if (bits.length < 2 || bits.slice(1).join(" ") !== last) continue;
    const other = NICK[bits[0]] ?? bits[0];
    if (other === full || (Math.min(first.length, bits[0].length) >= 3 && (bits[0].startsWith(first) || first.startsWith(bits[0])))) hits.add(id);
  }
  return hits.size === 1 ? [...hits][0] : null;
}
