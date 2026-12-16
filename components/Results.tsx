"use client";
/** What a scan found, best first. Fills in while the scan is still running. */
import type { ReactNode } from "react";
import { cents, count, ended, matchupLine, nothingText, pastLeads, problems, problemText, setAside, type MatchupLine } from "@/lib/display";
import { feeds, type Lineup, type Scan } from "@/lib/flow";
import { commas } from "@/lib/format";
import type { CalibrationRecord } from "@/lib/models/common";
import { shown, type ParlayData } from "@/lib/results";
import { rangeLabel, type Settings } from "@/lib/settings";
import { fmtEt } from "@/lib/time";
import { FeedTable, Matchup } from "./Matchup";
import { ParlayCard } from "./ParlayCard";
import { MorePicks, PickCard, PickTable, type OnShow } from "./PickCard";
import { Expander, Icon, Notice, Spinner } from "./ui";

/** Leads and ideas shown in full. The rest go in a table or behind a heading. */
export const LEAD_CARDS = 6, IDEA_CARDS = 3;
/** Notes about picks that stopped qualifying. */
const MAX_NOTES = 6;

interface Props {
  scan: Scan;
  past: CalibrationRecord;
  /** What stopped the last price refresh. */
  trouble?: string;
  refreshing?: boolean;
  onRefresh?: () => void;
  onLineup?: (lineup: Lineup) => void;
}
export function Results({ scan, past, trouble = "", refreshing = false, onRefresh, onLineup }: Props) {
  const { games, settings, done } = scan, { singles, leads, far, near } = shown(games), cards = { settings, past }, missing = problems(scan), bought = scan.quoted.filter((p) => p.label === "Buy");
  const card = (x: OnShow) => <PickCard key={`${x.game.game.game_id} ${x.pick.text}`} {...x} {...cards} />;
  return (
    <>
      <ul className="lines">{scan.lines.map((r, i) => <Line key={i} {...matchupLine(scan, r)} />)}</ul>
      {!done && <Progress {...scan} />}
      {games.length > 0 && <>
        {done && missing.length > 0 && <Notice icon="alert" warn>Finished without some data. {missing.map((p) => <span key={p.name + p.detail}><b>{p.name}</b>{problemText(p)} </span>)}</Notice>}
        <div className="row between">
          <p className="quiet">Scanned {fmtEt(scan.at)}. Prices are the average cost of {commas(settings.quantity)} contracts. Ranked by the low end of the model's {rangeLabel(settings)} range, after fees.{scan.unsaved && ` Not saved: ${ended(scan.unsaved)}`}</p>
          <button type="button" className="button" disabled={!done || refreshing} onClick={onRefresh}>{refreshing ? <><Spinner />Refreshing prices</> : "Refresh prices"}</button>
        </div>
        {trouble && <Notice icon="alert" warn>Prices were not refreshed. {ended(trouble)}</Notice>}

        <section><h2>Best bets</h2>
          {singles.map(card)}
          {bought.map((p) => <ParlayCard key={p.listing!.market_id} parlay={p} settings={settings} />)}
          {!singles.length && !bought.length && (done ? <Notice icon="none"><b>No qualifying bet.</b> {nothingText(scan)}</Notice> : <p className="quiet">None so far.</p>)}
        </section>

        {leads.length + far.length > 0 && <section><h2>Model leads</h2>
          <p className="quiet">Worth researching, not yet worth buying: the model is the only thing that likes them. {pastLeads(past, [...leads, ...far].map((x) => x.game.game.league))}</p>
          {leads.slice(0, LEAD_CARDS).map(card)}
          <MorePicks rows={leads.slice(LEAD_CARDS)} word="more lead" />
          {far.length > 0 && <Expander title={`${count(far.length, "lead")} set aside as too far from the price`} open={!leads.length}><SetAside rows={far} {...cards} /></Expander>}
        </section>}

        <Parlays scan={scan} />

        {near.length > 0 && <section><h2>Passed, but close</h2>
          <p className="quiet">At the low end of the range these make less than your {cents(settings.min_edge)} minimum. The model would consider them at a lower price.</p>
          <PickTable label="Passed, but close" rows={near} />
        </section>}
        {scan.dropped.slice(0, MAX_NOTES).map((note, i) => <p key={i} className="quiet">No longer qualifies: {note}.</p>)}

        <section><h2>Matchups</h2>
          {games.map((g) => <Matchup key={g.game.game_id} game={g} lineup={scan.lineup} onLineup={done ? onLineup : undefined} />)}
        </section>
        {done && <Expander title="What loaded and what is missing"><FeedTable label="Every feed this scan used" rows={feeds(scan)} /></Expander>}
      </>}
    </>
  );
}

export const SetAside = ({ rows, past, settings }: { rows: readonly OnShow[]; past: CalibrationRecord; settings: Settings }) =>
  <><p className="quiet">{setAside(past, rows.map((x) => x.game.game.league), settings.max_lead_gap)}</p><PickTable label="Leads set aside" rows={rows} /></>;

const MARKS: Record<MatchupLine["state"], ReactNode> = { found: <Icon name="check" />, skipped: <Icon name="skip" />, failed: <Icon name="alert" />, waiting: <Spinner /> };
const Line = ({ state, name, text, alert }: MatchupLine) => <li className={state}>{MARKS[state]}<span><b>{name}</b>{text}{alert && <b> {alert}</b>}</span></li>;

const Progress = ({ busy, share }: Scan) => (
  <div className="progress" role="status"><progress max={1} value={share} aria-label="Scan progress" />{busy.map((x) => <p key={x} className="quiet">{x}</p>)}</div>
);

/** Quoted combinations that are not buys, then combinations nobody is offering. */
export function Parlays({ scan }: { scan: Scan }) {
  const { settings, quoted, ideas, search: s } = scan, leads = quoted.filter((p) => p.label === "Model lead"), closest = quoted.filter((p) => p.evaluation?.avgPrice).slice(0, 2);
  const cards = (rows: readonly ParlayData[]) => rows.map((p, i) => <ParlayCard key={p.listing?.market_id ?? i} parlay={p} settings={settings} />), nothing = !leads.length && !quoted.some((p) => p.label === "Buy");
  // Until the search is over there is nothing to say about what it found.
  if (!settings.search_parlays || !scan.games.some((g) => g.markets.length) || (!s && !scan.done)) return null;
  return (
    <section><h2>Parlays</h2>
      {s?.error ? <Notice icon="alert" warn>The search for live combos failed: {ended(s.error)}</Notice>
        : s && <p className="quiet">Searched {commas(s.searched)} Kalshi combos listed in the last {s.minutes} minutes{s.failed ? " (part of the list did not load)" : s.complete ? "" : " (the list was longer than the search limit)"}: {commas(s.inGames)} on these games, {commas(s.withOffer)} with a live offer. Polymarket US shows combo prices only after sign-in, so none are included.</p>}
      {cards(leads)}
      {nothing && <><Notice icon="none"><b>No quoted parlay qualifies.</b>{closest.length > 0 && ` The closest ${closest.length === 1 ? "is" : "are"}:`}</Notice>{cards(closest)}</>}
      {ideas.length > 0 && <>
        <h3>Unpriced ideas</h3>
        <p className="quiet">The model likes these together, but nobody is publicly offering the exact combination. On Kalshi you can build one and ask for a quote.</p>
        {cards(ideas.slice(0, IDEA_CARDS))}
        {ideas.length > IDEA_CARDS && <Expander title={count(ideas.length - IDEA_CARDS, "more idea")}>{cards(ideas.slice(IDEA_CARDS))}</Expander>}
      </>}
    </section>
  );
}
