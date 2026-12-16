/** Match the combinations Kalshi lists to the markets in a scan. */
import type { Combo, GameResult, Leg } from "./results";

/** The part of a market's ticker that names its game, such as '26DEC14PITJAX'. */
export const gameCode = (ticker: string): string => ticker.split("-")[1] ?? "";

/** Every Kalshi game code in a scan. */
export const gameCodes = (games: readonly GameResult[]): string[] =>
  [...new Set(games.flatMap((g) => g.markets.flatMap((m) => m.prices.flatMap((x) => (x.venue === "kalshi" && gameCode(x.market_id) ? [gameCode(x.market_id)] : [])))))].sort();

export interface Matched {
  combo: Combo;
  legs: Leg[];
}

/** Combos whose every leg has a forecast here. The others are counted by the kind of market that is missing. */
export function matchCombos(combos: readonly Combo[], games: readonly GameResult[]): { matched: Matched[]; unmodelled: Record<string, number> } {
  const known = new Map<string, Leg>(), unmodelled: Record<string, number> = {};
  for (const { game, markets, pages } of games) {
    for (const { bet, text, p, prices } of markets) {
      for (const { venue, market_id, side, page, bid, ask } of prices) {
        if (venue !== "kalshi") continue;
        const { league, game_id, title, start } = game;
        known.set(`${market_id}|${side}`, { game: { league, game_id, title, start }, bet, text, p, listing: { venue, market_id, side, url: pages[page], bid, ask }, cost: null, edge: 0 });
      }
    }
  }
  const matched = combos.flatMap((combo): Matched[] => {
    const legs = combo.legs.map((x) => known.get(`${x.ticker}|${x.side}`)), gap = legs.findIndex((x) => !x);
    if (gap < 0) return [{ combo, legs: legs as Leg[] }];
    const series = combo.legs[gap].ticker.split("-")[0];
    unmodelled[series] = (unmodelled[series] ?? 0) + 1;
    return [];
  });
  return { matched, unmodelled };
}
