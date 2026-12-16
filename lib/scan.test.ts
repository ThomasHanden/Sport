/**
 * Whole scans against made-up exchanges: failed feeds, missing quotes, moving prices and labels.
 *
 * Every scan here goes through the same steps as the page, with each request and answer turned into JSON and back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BadRequest } from "./checks";
import { prop, terms, type Bet, type Prop } from "./contracts";
import type { Store } from "./db";
import * as explain from "./explain";
import type { Game, Listing } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import * as polymarketUs from "./feeds/polymarketUs";
import * as weather from "./feeds/weather";
import { choose, feeds, newScan, oldestPrice, refreshPrices, runScan, type Lineup, type Scan } from "./flow";
import { FetchError } from "./http";
import { Schedules } from "./matchups";
import type { Calibration } from "./models/common";
import * as nfl from "./models/nfl";
import { bestPrice, hingesOn, shown, type PickData, type ResolvedLine } from "./results";
import type { Models } from "./scan";
import { makeSettings, type Settings } from "./settings";
import { direct, info, runStep, type Base, type Call, type StepName } from "./steps";
import { clock } from "./time";
import { fakeModel, FakeVenue, flatCalibration, game, listing, OFFLINE, pastPicks, player, QB, QUICK, quote, simulateFake, WR } from "./testing/helpers";

const G = game(), YARDS = player(G.game_id, WR, "receiving_yards", 60), PASSING = player(G.game_id, QB, "passing_yards", 200);      // the model gives the first about 65%
const yards = (ask = 0.5, more = {}): Listing => listing(YARDS, true, ask, { bid: ask - 0.02, ...more }), passing = (ask: number, more = {}): Listing => listing(PASSING, true, ask, { bid: ask - 0.02, ...more });
const onKalshi = (...rows: Listing[]) => new FakeVenue("kalshi", rows);

interface Setup {
  venue?: FakeVenue;
  poly?: FakeVenue;
  settings?: Partial<Settings>;
  combos?: object[] | Error;
  /** Parts of the combo list that fail to load. */
  lost?: number;
  calib?: Calibration;
  model?: explain.Model;
  games?: Game[];
  lineup?: Lineup;
  store?: Store | null;
  late?: () => boolean;
  /** Steps that fail, and why. */
  broken?: Partial<Record<StepName, string>>;
}
let call: Call;

/** One press of the Scan button. */
async function run({ venue = onKalshi(), poly = new FakeVenue("polymarket_us"), settings = {}, combos = [], lost = 0, calib = flatCalibration(), model = fakeModel(), games = [G], lineup = {}, store = null, late = () => false, broken = {} }: Setup = {}): Promise<Scan> {
  vi.spyOn(Schedules.prototype, "load").mockImplementation(async () => structuredClone(games));
  for (const [feed, fake] of [[kalshi, venue], [polymarketUs, poly]] as const) {
    vi.spyOn(feed, "fetchGame").mockImplementation((client, g) => fake.fetchGame(client, g));
    vi.spyOn(feed, "refresh").mockImplementation((client, rows) => fake.refresh(client, rows));
  }
  vi.spyOn(weather, "kickoffWeather").mockResolvedValue({ weather: null, status: null });
  vi.spyOn(explain, "headToHead").mockReturnValue({ rows: [], summary: "", same: "" });
  vi.spyOn(nfl, "simulateNfl").mockImplementation(simulateFake);
  vi.spyOn(kalshi, "comboListings").mockImplementation(async (_client, _minutes, _pages, keep) => {
    if (combos instanceof Error) throw combos;
    return { seen: combos.length, small: combos.length, markets: (combos as { mve_selected_legs: object[] }[]).filter((m) => keep(m.mve_selected_legs)), complete: !lost, errors: lost };
  });
  const base: Base = { client: OFFLINE, calib, models: { get: async () => model } as unknown as Models, store: async () => store, late };
  const ask = direct(base);
  call = (name, body) => (broken[name] ? Promise.reject(new Error(broken[name])) : ask(name, body));
  return runScan(call, newScan(games.map((g): ResolvedLine => ({ line: info(g).title, status: "ready", reason: "", games: [info(g)] })), [], makeSettings({ ...QUICK, ...settings }), lineup));
}
afterEach(() => { vi.restoreAllMocks(); });

const props = (rows: { pick: PickData }[]): Prop[] => rows.map((x) => x.pick.bet.prop);
const status = (scan: Scan, word: string) => feeds(scan).filter((s) => s.name.includes(word));
const price = (p: PickData) => bestPrice(p).evaluation;

// -- labels -------------------------------------------------------------------------------------
describe("labels", () => {
  it("a cheap price is a lead until something else supports it", async () => {
    const alone = shown((await run({ venue: onKalshi(yards()) })).games);
    expect(alone.singles).toEqual([]);
    expect(props(alone.leads)).toEqual([YARDS]);
    const proven = shown((await run({ venue: onKalshi(yards()), calib: flatCalibration(pastPicks(true)) })).games);
    expect([props(proven.singles), proven.leads]).toEqual([[YARDS], []]);
    expect(proven.singles[0].pick.backing).toContain("beat Kalshi's prices");
    expect(shown((await run({ venue: onKalshi(yards()), settings: { require_support: false } })).games).singles).toHaveLength(1);
  });
  it("sportsbook agreement makes it a buy", async () => {
    const g = game(undefined, undefined, undefined, 6, { home_moneyline: -190, away_moneyline: 170 }), win = prop("NFL", g.game_id, "winner", 1);        // about 64% for the home side
    const { singles } = shown((await run({ games: [g], venue: onKalshi(listing(win, true, 0.4, { bid: 0.38, terms: terms({ tie: "half" }) })) })).games);
    expect(props(singles)).toEqual([win]);
    expect(singles[0].pick.backing).toContain("Sportsbook odds agree");
  });
  it("when nothing clears there is no pick, and the near misses are listed", async () => {
    const scan = await run({ venue: onKalshi(yards(0.64)) }), { singles, leads, near } = shown(scan.games);
    expect([singles, leads, scan.quoted]).toEqual([[], [], []]);
    expect(near.map((x) => price(x.pick).label)).toEqual(["Pass"]);
  });
  it("every pick answers the four questions", async () => {
    const { pick } = shown((await run({ venue: onKalshi(yards()) })).games).leads[0], { listing: x, evaluation } = bestPrice(pick);
    expect(pick.text).toBe("Reid Catcher: 60 or more receiving yards");          // what
    expect([x.button, x.section !== "", x.url !== ""]).toEqual(["Yes", true, true]);      // where
    expect([pick.support !== "", pick.risk !== ""]).toEqual([true, true]);        // why, and why not
    expect(evaluation.maxBuy).not.toBeNull();                                     // when to pass
    expect(x.quote!.fetchedAt).toBeGreaterThan(0);
  });
  it("neighboring lines are one idea", async () => {
    const rows = ([[55, 0.57], [60, 0.5], [65, 0.42]] as const).map(([k, ask]) => listing(player(G.game_id, WR, "receiving_yards", k), true, ask, { bid: ask - 0.02 }));
    const { leads } = shown((await run({ venue: onKalshi(...rows) })).games);
    expect([leads.length, leads[0].pick.also.length]).toEqual([1, 2]);
  });
  it("the comparison of venues gives every line its own verdict, not only the one that got a card", async () => {
    const rows = ([[55, 0.57], [60, 0.5], [65, 0.6]] as const).map(([k, ask]) => listing(player(G.game_id, WR, "receiving_yards", k), true, ask, { bid: ask - 0.02 })), verdicts = (s: Scan) => s.games[0].markets.map((m) => m.verdict);
    expect(verdicts(await run({ venue: onKalshi(...rows) }))).toEqual(["Clears on the model", "Clears on the model", "Pass"]);
    expect(verdicts(await run({ venue: onKalshi(...rows), calib: flatCalibration(pastPicks(true)) }))).toEqual(["Buy", "Buy", "Pass"]);
    expect(verdicts(await run({ venue: new FakeVenue("kalshi", rows, { bookError: "Timed out" }) }))).toEqual(["Top price only", "Top price only", "Pass"]);
  });
  it("a lead far above the price is set aside, and never goes into a parlay idea", async () => {
    const scan = await run({ venue: onKalshi(yards(0.2), passing(0.42)) }), { far, leads } = shown(scan.games);
    expect([props(far), props(leads)]).toEqual([[YARDS], [PASSING]]);
    expect(scan.ideas.flatMap((p) => p.legs.map((x) => x.bet.prop))).not.toContainEqual(YARDS);
  });
});

// -- missing and failing data -------------------------------------------------------------------
describe("missing and failing data", () => {
  it("one exchange failing does not stop the scan", async () => {
    const venue = new FakeVenue("kalshi", [], { error: "Server error (503) after 5 tries" }), poly = new FakeVenue("polymarket_us", [yards(0.5, { venue: "polymarket_us" })]);
    const scan = await run({ venue, poly }), [bad] = status(scan, "Kalshi markets");
    expect([bad.ok, bad.detail]).toEqual([false, "Server error (503) after 5 tries"]);
    expect(bestPrice(shown(scan.games).leads[0].pick).listing.venue).toBe("polymarket_us");
  });
  it("a bet whose order book fails is never recommended", async () => {
    const scan = await run({ venue: new FakeVenue("kalshi", [yards()], { bookError: "Timed out after 5 tries" }) }), { singles, leads } = shown(scan.games);
    expect([singles, leads]).toEqual([[], []]);
    expect(status(scan, "order books")[0].ok).toBe(false);
  });
  it("a market with no offers is no quote", async () => {
    const rows = [yards(), passing(0.42)], scan = await run({ venue: new FakeVenue("kalshi", rows, { books: { [rows[1].market_id]: quote([], 0.4) } }) });
    expect(scan.games[0].markets.find((m) => m.bet.prop.subject === QB)!.verdict).toBe("No quote");
    expect(props(shown(scan.games).leads)).toEqual([YARDS]);
  });
  it("quantity comes from the whole book, not the top price", async () => {
    const book = quote([[0.5, 10], [0.66, 5000]], 0.48), x = yards(), scan = await run({ venue: new FakeVenue("kalshi", [x], { books: { [x.market_id]: book } }) }), { leads, near } = shown(scan.games);      // only ten at the good price
    expect(leads).toEqual([]);
    expect(price(near[0].pick).label).toBe("Too thin");
    expect(price(near[0].pick).reason).toContain("10 of 100");
  });
  it("a price that moves during the scan is dropped and mentioned", async () => {
    const x = yards(), venue = onKalshi(x);
    venue.onRefresh = (asked) => { venue.books = asked ? { [x.market_id]: quote([[0.66, 5000]], 0.64) } : {}; };
    const scan = await run({ venue });
    expect(shown(scan.games).leads).toEqual([]);
    expect(scan.dropped.join()).toContain("the price moved while the scan ran");
  });
  it("a model failure still shows the exchanges", async () => {
    const scan = await run({ venue: onKalshi(yards()), model: fakeModel({}, "No usable roster") }), [g] = scan.games;
    expect([g.error, g.listed.kalshi, g.picks]).toEqual(["No usable roster", 1, []]);
  });
  it("a started game is skipped with a reason", async () => {
    const scan = await run({ games: [game(undefined, undefined, undefined, -0.5)] });
    expect([scan.games, scan.lines[0].status]).toEqual([[], "skipped"]);
    expect(scan.lines[0].reason).toContain("started at");
  });
  it("a request that fails only loses its own part", async () => {
    const fails = await run({ venue: onKalshi(yards()), broken: { game: "The server did not answer" } });
    expect([fails.games, fails.failed, fails.done]).toEqual([[], { [G.game_id]: "The server did not answer" }, true]);
    const model = fakeModel({ play: 0.6, status: "Questionable (Ankle)" }), rest = await run({ venue: onKalshi(yards(), passing(0.42)), model, broken: { parlays: "Parlays broke", whatif: "What-ifs broke", combos: "Combos broke" } });
    expect(shown(rest.games).leads).toHaveLength(2);
    expect([status(rest, "Parlays")[0].detail, status(rest, "Lineup what-ifs")[0].detail, rest.search!.error]).toEqual(["Parlays broke", "What-ifs broke", "Combos broke"]);
  });
});

// -- settlement, players and repeatability ------------------------------------------------------
describe("settlement and players", () => {
  it("contracts that settle differently never share a row", async () => {
    const poly = new FakeVenue("polymarket_us", [yards(0.2, { venue: "polymarket_us", terms: terms({ absent: "loses" }) })]);
    expect((await run({ venue: onKalshi(yards()), poly })).games[0].markets.map((m) => m.prices.length)).toEqual([1, 1]);
  });
  it("the same contract on two venues uses the cheaper one", async () => {
    const { pick } = shown((await run({ venue: onKalshi(yards(0.54)), poly: new FakeVenue("polymarket_us", [yards(0.5, { venue: "polymarket_us" })]) })).games).leads[0];
    expect([pick.prices.length, bestPrice(pick).listing.venue]).toEqual([2, "polymarket_us"]);
  });
  it("a teammate in doubt shows the forecast both ways", async () => {
    const scan = await run({ venue: onKalshi(passing(0.42)), model: fakeModel({ play: 0.6, status: "Questionable (Ankle)" }) }), { leads, near } = shown(scan.games);
    const row = [...leads, ...near].flatMap((x) => x.pick.scenarios).find((s) => s.name === "Reid Catcher")!;
    expect(row.active.p).toBeGreaterThan(row.out.p + 0.1);
  });
  it("leads that hinge on a doubtful player come last", async () => {
    const total = prop("NFL", G.game_id, "total", 30), model = fakeModel({ play: 0.6, status: "Questionable (Ankle)" });      // the total holds whoever plays
    const { leads } = shown((await run({ venue: onKalshi(passing(0.38), listing(total, true, 0.68, { bid: 0.66 })), model })).games);
    expect(leads.map((x) => [x.pick.bet.prop.kind, hingesOn(x.pick).length > 0])).toEqual([["total", false], ["player", true]]);
  });
  it("marking a player out removes those props", async () => {
    const [g] = (await run({ venue: onKalshi(yards()), lineup: { [WR]: "out" } })).games;
    expect([g.picks, g.markets]).toEqual([[], []]);
    expect(g.unsupported.kalshi).toHaveProperty("Player is expected to sit out");
  });
});

describe("repeatability", () => {
  it("the same inputs give the same forecast", async () => {
    const [a, b] = [await run({ venue: onKalshi(yards()) }), await run({ venue: onKalshi(yards()) })];
    expect(a.games[0].outlook!.inputs).toBe(b.games[0].outlook!.inputs);
    expect(a.games[0].picks[0].view).toEqual(b.games[0].picks[0].view);
  });
  it("the fingerprint changes with any input", async () => {
    const prints: string[] = [];
    for (const person of [{}, { trate: 0.2 }, { trate: 0.21 }, { play: 0.9 }]) prints.push((await run({ model: fakeModel(person) })).games[0].outlook!.inputs);
    expect(new Set(prints).size).toBe(4);
  });
  it("the price being judged never changes the forecast", async () => {
    const [a, b] = [await run({ venue: onKalshi(yards(0.2)) }), await run({ venue: onKalshi(yards(0.6)) })].map((s) => s.games[0].markets[0]);
    expect(a.p).toBe(b.p);
  });
});

// -- parlays ------------------------------------------------------------------------------------
describe("parlays", () => {
  const legs = (a: number, b: number) => [yards(a, { market: "KXREC-G1-A" }), passing(b, { market: "KXPASS-G1-B" })];
  const combo = (rows: Listing[], ask = "0.0500", size = "500.00") =>
    ({ ticker: "KXMVE-1", mve_selected_legs: rows.map((x) => ({ market_ticker: x.market_id, side: x.side })), yes_ask_dollars: ask, yes_ask_size_fp: size, rules_primary: "", title: "combo" });

  it("a live combo on these games is priced", async () => {
    const rows = legs(0.63, 0.55), scan = await run({ venue: new FakeVenue("kalshi", rows, { books: { "KXMVE-1": quote([[0.1, 500]], 0.08) } }), combos: [combo(rows, "0.1000")] });
    expect(scan.quoted).toHaveLength(1);
    const [p] = scan.quoted;
    expect([p.evaluation!.avgPrice, p.label]).toEqual([0.1, "Buy"]);
    expect(p.joint!.p).toBeGreaterThan(p.joint!.product);
  });
  it("combos without an offer or outside the scan are left out", async () => {
    const rows = legs(0.63, 0.55), scan = await run({ venue: onKalshi(...rows), combos: [combo(rows, "0.0000", "0.00"), combo([rows[0], yards(0.5, { market: "KXREC-OTHER-A" })])] });
    expect([scan.quoted, scan.search!.inGames, scan.search!.withOffer]).toEqual([[], 1, 0]);
  });
  it("a combo list that loads only in part is used, and the gap is reported", async () => {
    const rows = legs(0.63, 0.55), setup = { venue: new FakeVenue("kalshi", rows, { books: { "KXMVE-1": quote([[0.1, 500]], 0.08) } }), combos: [combo(rows, "0.1000")] };
    const part = await run({ ...setup, lost: 1 }), [row] = status(part, "Kalshi combos");
    expect([part.quoted.length, part.search!.failed, row.ok, row.detail.endsWith("1 with a live offer. Part of the list did not load")]).toEqual([1, true, true, true]);
    expect(status(await run(setup), "Kalshi combos")[0].detail).toMatch(/1 with a live offer$/);
  });
  it("a failed combo search is reported, and ideas still appear", async () => {
    const scan = await run({ venue: onKalshi(...legs(0.5, 0.4)), combos: new FetchError("https://example.com", "Rate limited (429) after 5 tries") });
    expect(scan.search!.error).toContain("Rate limited (429)");
    expect(status(scan, "Kalshi combos")[0].ok).toBe(false);
    expect(scan.ideas.length).toBeGreaterThan(0);
    expect(new Set(scan.ideas.map((p) => p.label))).toEqual(new Set(["Unpriced idea"]));
  });
  it("turning parlays off skips the search", async () => {
    const scan = await run({ venue: onKalshi(...legs(0.5, 0.4)), settings: { search_parlays: false } });
    expect([scan.ideas, scan.search, vi.mocked(kalshi.comboListings).mock.calls.length]).toEqual([[], null, 0]);
  });
});

// -- what only this version has -----------------------------------------------------------------
describe("reading prices again", () => {
  it("keeps what still pays, drops what doesn't, and leaves every forecast alone", async () => {
    const rows = [yards(), passing(0.42)], venue = onKalshi(...rows), scan = await run({ venue });
    venue.books = { [rows[0].market_id]: quote([[0.66, 5000]], 0.64) };
    const after = await refreshPrices(call, scan), { leads, near } = shown(after.games);
    expect([props(leads), props(near)]).toEqual([[PASSING], [YARDS]]);
    expect(after.dropped).toEqual(["Reid Catcher: 60 or more receiving yards (Steelers at Jaguars): the price moved"]);
    expect(near[0].pick.view).toEqual(shown(scan.games).leads.find((x) => x.pick.bet.prop.subject === WR)!.pick.view);
    expect(price(near[0].pick).avgPrice).toBe(0.66);
  });
  it("puts the new prices in the comparison of venues too", async () => {
    const rows = [yards(), passing(0.42)], venue = onKalshi(...rows), scan = await run({ venue }), of = (s: Scan, who: string) => s.games[0].markets.find((m) => m.bet.prop.subject === who)!;
    expect(of(scan, WR).verdict).toBe("Clears on the model");
    venue.books = { [rows[0].market_id]: quote([[0.66, 5000]], 0.64) };
    const after = await refreshPrices(call, scan);
    expect([of(after, WR).verdict, of(after, WR).prices[0]]).toEqual(["Pass", { ...of(scan, WR).prices[0], bid: "0.64", ask: "0.66", average: 0.66, allIn: price(shown(after.games).near[0].pick).allIn }]);
    expect(of(after, QB)).toEqual(of(scan, QB));
  });
  it("brings a close miss up when its price falls", async () => {
    const x = yards(0.64), venue = onKalshi(x), scan = await run({ venue });
    venue.books = { [x.market_id]: quote([[0.5, 5000]], 0.48) };
    const { leads, near } = shown((await refreshPrices(call, scan)).games);
    expect([props(leads), near]).toEqual([[YARDS], []]);
  });
  it("reports a book that does not load and recommends nothing from it", async () => {
    const venue = onKalshi(yards()), scan = await run({ venue });
    venue.bookError = "Timed out after 5 tries";
    const after = await refreshPrices(call, scan);
    expect(status(after, "order books")[0].detail).toBe("Timed out after 5 tries");
  });
  it("lets go of a game once it has started, whatever its price does then", async () => {
    const rows = [yards(0.5), passing(0.4)], venue = onKalshi(...rows), scan = await run({ venue });
    expect([shown(scan.games).leads.length, scan.ideas.length]).toEqual([2, 1]);
    venue.books = Object.fromEntries(rows.map((x) => [x.market_id, quote([[0.05, 5000]], 0.04)]));
    vi.spyOn(clock, "now").mockReturnValue(G.start);
    const after = await refreshPrices(call, scan);
    expect([after.games[0].picks, after.ideas, oldestPrice(after)]).toEqual([[], [], null]);
    expect(after.dropped).toHaveLength(2);
    expect(after.dropped).toContain("Reid Catcher: 60 or more receiving yards (Steelers at Jaguars): the game has started");
  });
  it("prices a combo again without simulating again", async () => {
    const rows = [yards(0.63, { market: "KXREC-G1-A" }), passing(0.55, { market: "KXPASS-G1-B" })], venue = new FakeVenue("kalshi", rows, { books: { "KXMVE-1": quote([[0.1, 500]], 0.08) } });
    const combos = [{ ticker: "KXMVE-1", mve_selected_legs: rows.map((x) => ({ market_ticker: x.market_id, side: x.side })), yes_ask_dollars: "0.1000", yes_ask_size_fp: "500.00", rules_primary: "" }], scan = await run({ venue, combos });
    const before = vi.mocked(nfl.simulateNfl).mock.calls.length;
    venue.books = { "KXMVE-1": quote([[0.9, 500]], 0.88) };
    const [p] = (await refreshPrices(call, scan)).quoted;
    expect([p.label, p.evaluation!.avgPrice, p.joint]).toEqual(["Pass", 0.9, scan.quoted[0].joint]);
    expect(vi.mocked(nfl.simulateNfl).mock.calls.length).toBe(before);
  });
});

describe("the time limit", () => {
  it("a step that runs out of time returns what it has and says what is missing", async () => {
    const model = fakeModel({ play: 0.6, status: "Questionable (Ankle)" }), scan = await run({ venue: onKalshi(yards(0.5, { market: "KXREC-G1-A" }), passing(0.42, { market: "KXPASS-G1-B" })), model, late: () => true });
    expect(shown(scan.games).leads).toHaveLength(2);
    expect(status(scan, "Lineup what-ifs")[0].detail).toBe("Stopped at the time limit before Reid Catcher");
    expect(status(scan, "Parlays")[0].detail).toBe("Stopped at the time limit before Steelers at Jaguars");
    expect([scan.ideas, scan.done]).toEqual([[], true]);
  });
});

describe("saving", () => {
  it("a scan still works with no database, and says it is not being saved", async () => {
    const scan = await run({ venue: onKalshi(yards()) });
    expect([scan.unsaved, shown(scan.games).leads.length]).toEqual(["No database is connected, so scans are not being saved", 1]);
  });
  it("a database that fails does not sink the scan", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {}), store = { insert: async () => { throw new Error("token=SECRET was refused"); } } as unknown as Store;
    const scan = await run({ venue: onKalshi(yards()), store });
    expect([scan.unsaved, shown(scan.games).leads.length]).toEqual(["The database did not accept this scan, so it will be missing from the track record", 1]);
    expect(JSON.stringify(scan)).not.toContain("SECRET");
    expect(log).toHaveBeenCalled();
  });
});

describe("choosing between games", () => {
  const line = (text: string, ...games: Game[]): ResolvedLine => ({ line: text, status: games.length > 1 ? "choose" : "ready", reason: "", games: games.map(info) });
  const A = game("A"), B = game("B");

  it("uses the pick, or the first game without one", () => {
    expect(choose([line("x", A, B)], { 0: 1 })[0].games[0].game_id).toBe("B");
    expect(choose([line("x", A, B)], {})[0]).toMatchObject({ status: "ready", games: [{ game_id: "A" }], reason: "" });
  });
  it("scans a game picked twice once", () => {
    const [, again] = choose([line("first", A), line("second", A, B)], {});
    expect(again).toEqual({ line: "second", status: "skipped", games: [], reason: "Same game as 'first'" });
  });
});

describe("requests that are refused", () => {
  const base = {} as Base, ask = (name: StepName, body: unknown) => () => runStep(base, name, body), bet: Bet = { prop: YARDS, yes: true, terms: terms() };
  it.each<[string, StepName, unknown, string]>([
    ["nothing at all", "resolve", null, "body is missing"],
    ["text that is too long", "resolve", { text: "x".repeat(20_001), settings: {} }, "body.text is not valid text"],
    ["a setting that would use too much memory", "resolve", { text: "", settings: { draws: 1e6 } }, "Settings: draws must be a whole number from 10 to 1600"],
    ["a setting of the wrong type", "resolve", { text: "", settings: { quantity: "100" } }, "Settings: quantity has the wrong type"],
    ["a game id that could change an address", "game", { scan: "0123456789ab", league: "NFL", game_id: "../x", settings: {}, overrides: {} }, "body.game_id is not valid text"],
    ["a league it does not cover", "game", { scan: "0123456789ab", league: "MLB", game_id: "x", settings: {}, overrides: {} }, "body.league is not a known value"],
    ["a scan id it did not make", "game", { scan: "'; DROP TABLE picks", league: "NFL", game_id: "x", settings: {}, overrides: {} }, "body.scan is not valid text"],
    ["too many players to try", "whatif", { settings: {}, replay: { game: { league: "NFL", game_id: "x", title: "x", start: 1 }, context: { league: "NFL", home: { players: [] }, away: { players: [] } }, benchmarks: [] }, doubts: Array(5).fill({ id: "a", name: "a", team: "JAX", play: 0.5, status: "", role: 1, note: "", props: "" }), rows: [] }, "body.doubts must be a list of at most 4"],
    ["a market id that could change an address", "refresh", { settings: {}, quoted: [], picks: [{ title: "", group: "lead", bet, text: "", also: [], view: { p: 0.5, low: 0.5, high: 0.5, modelLow: 0.5, half: 0, play: 1, benchmark: null, benchmarkText: "", independent: false }, prices: [{ listing: { venue: "polymarket_us", market_id: "a/../../b" } }] }] }, "market_id is not valid text"],
    ["a chance above one", "whatif", { settings: {}, replay: { game: { league: "NFL", game_id: "x", title: "x", start: 1 }, context: { league: "NFL", home: { players: [] }, away: { players: [] } }, benchmarks: [] }, doubts: [], rows: [{ bet, p: 2 }] }, "body.rows[0].p is not a valid number"],
  ])("%s", (_, name, body, reason) => {
    expect(ask(name, body)).toThrow(BadRequest);
    expect(ask(name, body)).toThrow(reason);
  });
});
