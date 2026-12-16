/** Read live books again for what is on the page, and sort it again. Forecasts stay as they were. */
import type { Bet } from "./contracts";
import { feedStatus, type FeedStatus } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import { FetchError, type Source } from "./http";
import type { Calibration } from "./models/common";
import { openListing, openPrice, packParlay, packPrice, topOfBook } from "./pack";
import { parlayEdge, priceJoint } from "./parlays";
import type { Group, ParlayData, PriceData, ViewData } from "./results";
import { byEdge, isGood, refresh, split } from "./scan";
import type { Settings } from "./settings";
import { backing, best, type BetView } from "./value";

/** Near misses kept on the page. */
const NEAR = 12;

/** A pick as it stands on the page. */
export interface OnShow {
  /** 'Steelers at Jaguars' */
  title: string;
  group: Group;
  bet: Bet;
  text: string;
  view: ViewData;
  prices: PriceData[];
  also: string[];
}
/** What changed about it. The group is null when it no longer belongs on the page. */
export interface Change {
  group: Group | null;
  prices: PriceData[];
  best: number;
  backing: string;
  also: string[];
}
export interface Refreshed {
  /** In the order the picks were sent. */
  picks: Change[];
  dropped: string[];
  quoted: ParlayData[];
  status: FeedStatus[];
}

export async function requote(client: Source, settings: Settings, calib: Calibration, picks: readonly OnShow[], quoted: readonly ParlayData[]): Promise<Refreshed> {
  const status: FeedStatus[] = [], views = picks.map((p): BetView => ({ view: { bet: p.bet, ...p.view }, text: p.text, prices: p.prices.map((x) => openPrice(x, p.bet)) }));
  const rows = views.flatMap((view) => view.prices.filter((x) => x.live || x.listing.venue === "kalshi").map((price) => ({ view, price })));
  if (rows.length) await refresh(status, client, settings, rows);

  const order = [...views].sort(byEdge), good = order.filter(isGood), why = new Map(good.map((v) => [v, backing(v.view, best(v)!.evaluation, calib, settings)]));
  const groups = new Map(split(good, (v) => ({ bet: v.view.bet, p: v.view.p, breakEven: best(v)!.evaluation.breakEven, backing: why.get(v)! }), settings).map((x) => [x.view, x]));
  const near = new Set(order.filter((v) => !isGood(v)).slice(0, NEAR));
  return {
    picks: views.map((v, i) => {
      const placed = groups.get(v);
      return {
        group: placed?.group ?? (near.has(v) ? "near" : null), prices: v.prices.map(packPrice), best: v.prices.indexOf(best(v)!), backing: why.get(v) ?? "", also: placed?.also ?? picks[i].also,
      };
    }),
    dropped: picks.filter((p, i) => p.group !== "near" && !isGood(views[i])).map((p) => `${p.text} (${p.title}): the price moved`),
    quoted: await combos(client, settings, quoted, new Map(rows.map(({ price: { listing: x } }) => [`${x.market_id}|${x.side}`, topOfBook(x)])), status),
    status,
  };
}

/** Price the quoted combos again. `legs` holds the newest top of book for legs that are also on the page as singles. */
async function combos(client: Source, settings: Settings, quoted: readonly ParlayData[], legs: ReadonlyMap<string, { bid: string | null; ask: string | null }>, status: FeedStatus[]): Promise<ParlayData[]> {
  const live = quoted.flatMap((p) => (p.listing ? [{ p, listing: openListing(p.listing, p.legs[0].bet) }] : []));
  if (!live.length) return [...quoted];
  try { await kalshi.refresh(client, live.map((x) => x.listing)); } catch (err) {
    if (!(err instanceof FetchError)) throw err;
    status.push(feedStatus("Kalshi combo order books", false, err.reason, { url: err.url, used_for: "Parlay prices" }));
    return [...quoted];
  }
  return live.map(({ p, listing }) => {
    if (!p.joint) return { ...p, listing };
    const now = p.legs.map((x) => ({ ...x, listing: x.listing && { ...x.listing, ...legs.get(`${x.listing.market_id}|${x.listing.side}`) } }));
    return priceJoint(now, p.joint, listing, settings);
  }).sort((a, b) => parlayEdge(b) - parlayEdge(a)).map(packParlay);
}
