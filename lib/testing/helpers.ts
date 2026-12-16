/** A small made-up game, two made-up exchanges and a model that simulates it, so a whole scan runs offline. */
import { prop, terms, type Prop, type Terms } from "../contracts";
import type { Model } from "../explain";
import type { Game, Listing, Venue, VenueMarkets } from "../feeds/base";
import { FetchError, type Source } from "../http";
import { Calibration, Sim, type CalibrationRecord, type Force, type PlayerInfo } from "../models/common";
import type { NflContext, NflGameRow, NflPlayer, NflSide } from "../models/nfl";
import { dec, levels, makeQuote, uniformTicks, type Quote } from "../pricing";
import { Rng } from "../random";
import { makeSettings, type Settings } from "../settings";
import { byCode } from "../teams";
import { HOUR, now } from "../time";

export const QB = "00-qb", WR = "00-wr";
export const FAIR = terms({ absent: "fair_price" });
/** Fewer draws than the real app, so tests are quick. */
export const QUICK: Settings = makeSettings({ draws: 60, sims_per_draw: 100 });
/** Stands in where a test must not reach the network. */
export const OFFLINE: Source = {
  getJson: (url) => Promise.reject(new Error("A test asked for " + url)),
  getFile: (url) => Promise.reject(new Error("A test asked for " + url)),
};

export function game(id = "2026_15_PIT_JAX", home = "JAX", away = "PIT", hours = 6, extra: Game["extra"] = {}): Game {
  return {
    league: "NFL", game_id: id, home: byCode("NFL", home)!, away: byCode("NFL", away)!, start: now() + hours * HOUR, neutral: false, place: "Test Field", verified_by: ["test schedule"], notes: [],
    extra: { season: 2026, week: 15, home_team: home, away_team: away, final: false, ...extra },
  };
}
export const player = (game_id: string, subject: string, stat: string, k: number): Prop => prop("NFL", game_id, "player", k, subject, stat);

// -- the simulation -----------------------------------------------------------------------------
interface Options {
  draws?: number;
  sims?: number;
  seed?: number;
  force?: Force;
  home?: string;
  away?: string;
}

/** One quarterback and one receiver who share the same pass attempts. */
export function simulateGame({ draws = 60, sims = 200, seed = 1, force = {}, home = "JAX", away = "PIT" }: Options = {}): Sim {
  const rng = new Rng(seed), n = draws * sims, whole = (mean: number, sd: number) => Math.round(rng.normal(mean, sd)), usual = Array.from({ length: draws }, () => Math.max(rng.normal(34, 1.5), 15));
  const catchYards = new Int16Array(n), passYards = new Int16Array(n), us = new Int32Array(n), them = new Int32Array(n), plays = (id: string) => new Uint8Array(draws).fill(force[id] === false ? 0 : 1);
  for (let i = 0; i < n; i++) {
    const mid = usual[Math.floor(i / sims)], passes = Math.max(whole(mid, Math.sqrt(mid)), 1), caught = rng.binomial(passes, 0.2);
    catchYards[i] = Math.round(caught * rng.normal(11, 1.5));
    // Without the receiver those throws gain nothing.
    passYards[i] = (force[WR] === false ? 0 : catchYards[i]) + Math.round(rng.binomial(passes - caught, 0.5) * rng.normal(10, 1));
    them[i] = Math.max(whole(21, 7), 0);
    us[i] = Math.max(them[i] + whole(3, 13), 0);
  }
  const features = { snap_share: 0.9, target_share: 0, carry_share: 0, games_this_season: 12, team_attempts: 34, team_carries: 26, est_routes: 30, opp_rec_factor: 1 };
  const person = (id: string, name: string, position: string, more: object): [string, PlayerInfo] => [id, { id, name, team: home, position, play: 1, status: "", features: { ...features, ...more } }];
  return new Sim("NFL", draws, sims, us, them, new Map<string, Record<string, Int16Array>>([[QB, { passing_yards: passYards }], [WR, { receiving_yards: catchYards }]]),
    new Map([person(QB, "Quinn Passer", "QB", { carry_share: 0.1 }), person(WR, "Reid Catcher", "WR", { target_share: 0.25 })]), new Map([[QB, plays(QB)], [WR, plays(WR)]]), { home, away, seed, version: "fake-1" });
}

/** What the scan asks of simulateNfl, answered by the made-up game. A player marked out never appears. */
export function simulateFake(ctx: NflContext, draws: number, sims: number, seed: number, force: Force = {}): Sim {
  const sitting = Object.fromEntries(ctx.home.players.filter((r) => r.play === 0).map((r) => [r.id, false]));
  return simulateGame({ draws, sims, seed, force: { ...sitting, ...force }, home: ctx.home.code, away: ctx.away.code });
}

/** Enough of an NFL model for one game. `person` changes the receiver, for example to 'Questionable'. */
export function fakeModel(person: Partial<NflPlayer> = {}, error = ""): Model {
  const side = (code: string, opp: string, players: Partial<NflPlayer>[]): NflSide => ({ code, opp, mu: 22, attempts: 34, carries: 26, qb_id: QB, qb_name: "Quinn Passer", players } as NflSide);
  const qb = { id: QB, name: "Quinn Passer", points: 1, dropbacks: 400, swap: "" };
  return {
    version: "fake-1", p: {}, byPlayer: new Map(), byTeamPlayers: new Map(), tg: [], data: { games: [], roster: [], status: [] },
    context({ season, home_team, away_team }: NflGameRow, overrides: Record<string, string> = {}): NflContext {
      if (error) throw new RangeError(error);
      const mates = [{ id: QB, name: "Quinn Passer", play: 1, status: "", snap: 1 }, { id: WR, name: "Reid Catcher", play: 1, status: "", snap: 0.9, ...person }]
        .map((r) => ({ ...r, play: ({ out: 0, active: 1 } as Record<string, number>)[overrides[r.id]] ?? r.play }));
      const rank = { [home_team]: 1, [away_team]: 2 };
      return {
        league: "NFL", season, home: side(home_team, away_team, mates), away: side(away_team, home_team, []), margin: 3, total: 45,
        notes: { qb: { home: qb, away: qb }, rest: 0, weather_points: 0, hfa: 1.5, rank_off: rank, rank_def: rank },
      };
    },
  } as unknown as Model;
}

/** A record with no correction and a small past error for every market used here. */
export function flatCalibration(price_test: CalibrationRecord["price_test"] = {}, error = 0.015): Calibration {
  const families = Object.fromEntries(["winner", "margin", "total", "passing_yards", "receiving_yards"].map((k) => ["NFL:" + k, { slope: 1, shift: 0, error }]));
  return new Calibration({ families, default_error: error, price_test });
}
/** A price-test record in which receiving yards have, or haven't, beaten the market. */
export const pastPicks = (proven: boolean, over: object = {}): CalibrationRecord["price_test"] => {
  const families = { receiving_yards: { picks: 99, games: 50, won: 0.5, needed: 0.4, proven, ...over } };
  return { NFL: { gaps: [], families } } as unknown as CalibrationRecord["price_test"];
};

// -- the exchanges ------------------------------------------------------------------------------
type Offer = [price: number, contracts: number];
export const quote = (asks: Offer[], bid: number | null = null, depthKnown = true): Quote => makeQuote({ asks: levels(asks), fetchedAt: now(), bid: bid === null ? null : dec(String(bid)), depthKnown });

interface Extra {
  bid?: number;
  size?: number;
  venue?: Venue;
  market?: string;
  terms?: Terms;
}
export function listing(p: Prop, yes: boolean, ask: number | null = null, { bid, size = 5000, venue = "kalshi", market, terms: t }: Extra = {}): Listing {
  const market_id = market ?? [p.kind, p.subject, p.stat, p.threshold].join("-"), side = venue === "kalshi" ? (yes ? "yes" : "no") : yes ? "long" : "short";
  return {
    venue, market_id, side, bet: { prop: p, yes, terms: t ?? (p.kind === "player" ? FAIR : terms()) }, title: market_id, button: yes ? "Yes" : "No", section: "Test section", url: "https://example.com/" + market_id,
    fees: venue === "kalshi" ? { kind: "kalshi", multiplier: "1", precision: "0.0001" } : { kind: "flat", perContract: "0.01" }, ticks: uniformTicks("0.01"),
    quote: ask === null ? null : quote([[ask, size]], bid ?? null), player: "", team: "", rules: "",
  };
}

/** Lists what it is given. `books` replaces quotes on refresh, as a live order book would. */
export class FakeVenue {
  asked = 0;
  error = "";
  bookError = "";
  books: Record<string, Quote> = {};
  paused: string[] = [];
  /** Called before each refresh, with how many were asked for so far. */
  onRefresh: (asked: number) => void = () => {};

  constructor(readonly venue: Venue, public rows: Listing[] = [], over: Partial<Pick<FakeVenue, "error" | "bookError" | "books" | "paused" | "onRefresh">> = {}) {
    Object.assign(this, over);
  }

  async fetchGame(_client: Source, g: Game): Promise<VenueMarkets | null> {
    if (this.error) throw new FetchError("https://example.com", this.error);
    const listings = this.rows.filter((x) => x.bet.prop.game_id === g.game_id).map((x) => ({ ...x }));
    return listings.length ? { venue: this.venue, listings, unsupported: {}, event_url: "https://example.com/" + this.venue, start: g.start, paused: new Set(this.paused) } : null;
  }

  async refresh(_client: Source, rows: readonly Listing[]): Promise<void> {
    if (this.bookError) throw new FetchError("https://example.com", this.bookError);
    this.onRefresh(this.asked);
    this.asked += rows.length;
    for (const x of rows) {
      const q = this.books[x.market_id] ?? x.quote;
      x.quote = q && { ...q, fetchedAt: now(), depthKnown: true };
    }
  }
}
