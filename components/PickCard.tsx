"use client";
/** One bet: what it is, where it is, why the model likes it and when to pass. */
import type { ReactNode } from "react";
import { describeTerms, STATS } from "@/lib/contracts";
import { cents, centsCell, count, gapRecord, gapText, hinge, opportunity, pct, quoteLine, verdict } from "@/lib/display";
import { VENUES, whereToFind } from "@/lib/feeds/base";
import { commas, fixed, general } from "@/lib/format";
import type { CalibrationRecord } from "@/lib/models/common";
import { bestPrice, hingesOn, type GameResult, type LogRow, type PickData, type Window } from "@/lib/results";
import { rangeLabel, type Settings } from "@/lib/settings";
import { fmtEt, longDay } from "@/lib/time";
import { Expander, Figures, Notice, Out, RangeBar, Table } from "./ui";

export interface OnShow {
  game: GameResult;
  pick: PickData;
}

export function PickCard({ game: g, pick, settings, past }: OnShow & { settings: Settings; past: CalibrationRecord }) {
  const { listing, evaluation: ev } = bestPrice(pick), { p, low, high } = pick.view, lead = pick.group !== "single";
  const before = lead && ev.breakEven !== null ? gapRecord(past, g.game.league, p - ev.breakEven) : null, [swing] = hingesOn(pick);
  return (
    <article className="card">
      <header>
        <div>
          <h3>{pick.text}</h3>
          <p className="quiet"><b>{lead ? "Model lead" : "Buy"}</b> · {g.game.title}, {fmtEt(g.game.start)}{pick.flags.map((x) => ` · ${x}`).join("")}</p>
        </div>
        <Out href={listing.url} className="button">Open on {VENUES[listing.venue]}</Out>
      </header>
      <Figures of={[
        { label: "Price now", value: cents(ev.avgPrice), note: `${cents(ev.allIn)} with fees`, help: `Average price to buy ${commas(ev.qty)} contracts. ${cents(ev.allIn)} each with fees.` },
        { label: "Buy up to", value: cents(ev.maxBuy), note: `${commas(ev.maxBuySize)} on offer`, help: `Above this price, pass. ${commas(ev.maxBuySize)} contracts are on offer at or below it.` },
        { label: "Model", value: pct(p), note: `${pct(low)} to ${pct(high)}`, help: `${rangeLabel(settings)} range: ${pct(low)} to ${pct(high)}` },
        { label: "Break-even", value: pct(ev.breakEven), help: "The chance at which this price makes nothing and loses nothing after fees." },
        { label: lead ? "Net if the model is right" : "Expected net", value: cents(ev.net, true), note: `${cents(ev.netLow, true)} at the low end`, help: `Per $1 contract after fees. ${cents(ev.netLow, true)} at the low end of the range.` },
      ]} />
      <RangeBar low={low} p={p} high={high} need={ev.breakEven} />
      <p><b>Why:</b> {pick.support}.</p>
      {pick.backing && <p><b>Support besides the model:</b> {pick.backing}.</p>}
      <p><b>What could make it wrong:</b> {pick.risk}.</p>
      {before && <p><b>Track record:</b> {gapText(g.game.league, before)}.</p>}
      <p><b>Where:</b> {whereToFind(listing)}.</p>
      <p className="quiet">{quoteLine(pick)}</p>
      {swing && <Notice icon="swap" warn><b>This depends on {swing.name}.</b> {hinge(swing)}</Notice>}
      <Expander title="Evidence and rules"><Evidence game={g} pick={pick} /></Expander>
    </article>
  );
}

/** The research behind a bet, and exactly how it settles. */
export function Evidence({ game: g, pick }: OnShow) {
  const { prop, yes, terms } = pick.bet, { facts: f, view, prices, scenarios, also } = pick, margin = prop.kind === "winner" || prop.kind === "margin";
  // Margins are kept as home minus away. An away bet is about the away team, so its numbers are turned round.
  const flip = margin && !yes ? -1 : 1, [low, high] = [flip * f.low, flip * f.high].sort((a, b) => a - b), unit = prop.kind === "player" ? (STATS[prop.stat] ?? "points") : margin ? "point margin" : "points";
  const priced = prices.filter((x) => x.evaluation.allIn !== null), met = f.meetings;
  return (
    <>
      {prop.stat !== "double_double" && prop.stat !== "triple_double" &&
        <p>Projected <b>{fixed(flip * f.mean, 1)}</b> {unit}. Eight games in ten should land between <b>{fixed(low, 0)}</b> and <b>{fixed(high, 0)}</b>.</p>}
      {f.windows.length > 0 && <PastGames windows={f.windows} log={f.log} role={f.role}>{f.whose && <p className="quiet">{g.names[f.whose] ?? f.whose} games.</p>}</PastGames>}
      {prop.kind === "player" && <p className="quiet">Against this opponent: {met.length ? `cleared it in ${met.filter((m) => m.won).length} of ${met.length} games on file (${met.slice(-4).map((m) => `${longDay(m.ts)}: ${general(m.value)}`).join("; ")}). Not used in the forecast.` : "no games on file."}</p>}
      {scenarios.map((s) => <p key={s.name}><b>If {s.name} plays:</b> {pct(s.active.p)} to win, {verdict(s.active)}. <b>If not:</b> {pct(s.out.p)}, {verdict(s.out)}.</p>)}
      {view.benchmark !== null && <p><b>Sportsbook check:</b> {pct(view.benchmark)}, {view.benchmarkText}.</p>}
      {prices.length > 1 && <p><b>Same contract elsewhere:</b> {priced.map((x) => `${VENUES[x.listing.venue]} ${cents(x.evaluation.allIn)} with fees`).join("; ")}.</p>}
      {also.length > 0 && <p><b>Nearby lines that also clear the price:</b> {also.slice(0, 5).join("; ")}.</p>}
      <p><b>How it settles:</b> {describeTerms(terms).join(". ")}.</p>
      <Expander title="Venue's own rules"><p className="rules">{bestPrice(pick).listing.rules || "Not provided"}</p></Expander>
    </>
  );
}

/** Season, last ten and last five against a line, then the last ten games one by one. */
export function PastGames({ windows, log, role, children }: { windows: readonly Window[]; log: readonly LogRow[]; role: readonly string[]; children?: ReactNode }) {
  const inWindows = role.filter((c) => windows.some((w) => c in w.role)), games = log.slice(-10).reverse(), inGames = role.filter((c) => games.some((r) => c in r.role));
  return (
    <>
      <Table label="How often this line was cleared" rows={windows} columns={[
        { name: "Games", cell: (w) => w.label }, { name: "Played", cell: (w) => w.games, num: true },
        ...inWindows.map((c) => ({ name: c, cell: (w: Window) => opportunity(c, w.role[c], 1), by: (w: Window) => w.role[c], num: true })),
        { name: "Average", cell: (w) => fixed(w.average, 1), by: (w) => w.average, num: true },
        { name: "Cleared this line", cell: (w) => `${w.cleared} of ${w.games} (${pct(w.cleared / w.games)})`, by: (w) => w.cleared / w.games, num: true },
      ]} />
      {children}
      <Table label="The last ten games" rows={games} columns={[
        { name: "Date", cell: (r) => longDay(r.ts), by: (r) => r.ts }, { name: "Opponent", cell: (r) => `${r.home ? "vs" : "at"} ${r.opp}`, by: (r) => r.opp },
        ...inGames.map((c) => ({ name: c, cell: (r: LogRow) => opportunity(c, r.role[c], 0), by: (r: LogRow) => r.role[c], num: true })),
        { name: "Result", cell: (r) => general(r.value), by: (r) => r.value, num: true }, { name: "Cleared", cell: (r) => (r.won ? "Yes" : "No") },
      ]} />
    </>
  );
}

/** Many bets, one to a line. */
export function PickTable({ label, rows }: { label: string; rows: readonly OnShow[] }) {
  const ev = ({ pick }: OnShow) => bestPrice(pick).evaluation, where = ({ pick }: OnShow) => bestPrice(pick).listing;
  return (
    <Table label={label} rows={rows} columns={[
      { name: "Bet", cell: (r) => r.pick.text, wide: true }, { name: "Game", cell: ({ game: { game } }) => `${game.away.code} at ${game.home.code}` },
      { name: "Venue", cell: (r) => <Out href={where(r).url}>{VENUES[where(r).venue]}</Out>, by: (r) => where(r).venue },
      { name: "Price now", cell: (r) => centsCell(ev(r).avgPrice), by: (r) => ev(r).avgPrice, num: true }, { name: "Buy up to", cell: (r) => centsCell(ev(r).maxBuy), by: (r) => ev(r).maxBuy, num: true },
      { name: "Model", cell: (r) => pct(r.pick.view.p), by: (r) => r.pick.view.p, num: true }, { name: "Break-even", cell: (r) => pct(ev(r).breakEven), by: (r) => ev(r).breakEven, num: true },
      { name: "Low-end net", cell: (r) => centsCell(ev(r).netLow), by: (r) => ev(r).netLow, num: true, help: "What the bet makes or loses per contract, after fees, at the low end of the model's range." },
      { name: "Verdict", cell: (r) => (ev(r).label === "Buy" ? "Lead" : ev(r).label) },
    ]} />
  );
}

/** Opens a table of the bets that didn't get a card. */
export const MorePicks = ({ rows, word }: { rows: readonly OnShow[]; word: string }) => (rows.length ? <Expander title={count(rows.length, word)}><PickTable label={count(rows.length, word)} rows={rows} /></Expander> : null);
