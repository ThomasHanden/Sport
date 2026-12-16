"use client";
/** How saved picks turned out, how often forecasts come true, and how the same rule did on past games. */
import { useEffect, useState } from "react";
import { centsCell, dollars, ended, gapSize, pct } from "@/lib/display";
import { VENUES, type Venue } from "@/lib/feeds/base";
import { gradeAll, reasonOf } from "@/lib/flow";
import { commas, fixed } from "@/lib/format";
import type { CalibrationRecord, PriceTest } from "@/lib/models/common";
import type { Output } from "@/lib/steps";
import { fmtEt, parseIso } from "@/lib/time";
import type { Returns, TrackRecord as Saved } from "@/lib/track";
import { ask } from "./api";
import { ReliabilityChart } from "./ReliabilityChart";
import { Expander, Notice, Spinner, Table } from "./ui";

const TYPES: Record<string, string> = { single: "Buy", lead: "Model lead", "far lead": "Lead set aside", parlay: "Parlay buy", "parlay lead": "Parlay lead", idea: "Unpriced idea" };

export function TrackRecord({ past, say }: { past: CalibrationRecord; say: (words: string) => void }) {
  const [got, setGot] = useState<Output<"track"> | null>(null), [trouble, setTrouble] = useState(""), [grading, setGrading] = useState(false);
  const load = () => ask("track", {}).then((x) => { setGot(x); setTrouble(""); }, (err) => setTrouble(reasonOf(err)));
  useEffect(() => { void load(); }, []);
  async function grade(): Promise<void> {
    setGrading(true);
    try {
      const { settled, graded, open } = await gradeAll(ask);
      say(`Settled ${settled} picks and graded ${commas(graded)} forecasts. ${open} still open.`);
      await load();
    } catch (err) { setTrouble(reasonOf(err)); }
    setGrading(false);
  }
  return (
    <>
      <section><h2>Your saved picks</h2>
        {trouble && <Notice icon="alert" warn>{ended(trouble)}</Notice>}
        {!got && !trouble && <p className="quiet" role="status"><Spinner />Reading saved picks</p>}
        {got?.missing && <Notice icon="info">{got.missing}. The README explains how to add one on Vercel.</Notice>}
        {got?.record && <><button type="button" className="button" disabled={grading} onClick={() => void grade()}>{grading ? <><Spinner />Reading settlements</> : "Grade finished games"}</button><SavedPicks record={got.record} /></>}
      </section>
      <PastPrices past={past} /><Backtest past={past} />
    </>
  );
}

export function SavedPicks({ record: r }: { record: Saved }) {
  return (
    <>
      {!r.picks.length ? <p className="quiet">Nothing saved yet. Every scan saves its picks, forecasts and quotes before the game starts.</p> : <>
        <p className="quiet">{commas(r.settled)} settled, {commas(r.open)} waiting for results. Each bet counts once, at the first price saved before the game. Returns use the recorded price, size and fees, so ideas without a live price never get one.</p>
        {r.byType.length > 0 && <><PaperTable name="Type" rows={r.byType.map((x) => ({ ...x, name: TYPES[x.name] ?? x.name }))} /><PaperTable name="Model's chance" rows={r.byChance} /></>}
        <Table label="Saved picks, newest first" rows={[...r.picks].reverse()} columns={[
          { name: "Saved", cell: (p) => fmtEt(parseIso(p.made_at)), by: (p) => p.made_at }, { name: "Type", cell: (p) => TYPES[p.type] ?? p.type }, { name: "Bet", cell: (p) => p.bet, wide: true }, { name: "Venue", cell: (p) => (p.venue ? VENUES[p.venue as Venue] : "") },
          { name: "Price", cell: (p) => centsCell(p.avg_price), by: (p) => p.avg_price, num: true }, { name: "Model", cell: (p) => pct(p.p), by: (p) => p.p, num: true }, { name: "Result", cell: (p) => p.result ?? "open" },
          { name: "Profit", cell: (p) => (p.pnl === null ? "" : dollars(p.pnl)), by: (p) => p.pnl, num: true },
        ]} />
      </>}
      {r.graded > 0 && <><h3>How often saved forecasts came true <span className="quiet">({commas(r.graded)} graded lines)</span></h3><ReliabilityChart label="Saved forecasts" rows={r.forecasts} /></>}
    </>
  );
}

const PaperTable = ({ name, rows }: { name: string; rows: readonly Returns[] }) => (
  <Table label={`Returns by ${name.toLowerCase()}`} rows={rows} columns={[
    { name, cell: (r) => r.name }, { name: "Bets", cell: (r) => commas(r.bets), by: (r) => r.bets, num: true }, { name: "Model said", cell: (r) => pct(r.model, 1), by: (r) => r.model, num: true },
    { name: "Needed to break even", cell: (r) => pct(r.needed, 1), by: (r) => r.needed, num: true }, { name: "Won", cell: (r) => pct(r.won, 1), by: (r) => r.won, num: true }, { name: "Cost", cell: (r) => dollars(r.cost), by: (r) => r.cost, num: true },
    { name: "Profit after fees", cell: (r) => dollars(r.profit), by: (r) => r.profit, num: true }, { name: "Return", cell: (r) => pct(r.return, 1), by: (r) => r.return, num: true },
  ]} />
);

/** The app's own rule on past games, at the prices Kalshi showed before each one. */
export function PastPrices({ past }: { past: CalibrationRecord }) {
  const tests = ["NFL", "NBA"].flatMap((league): [string, PriceTest][] => { const t = past.price_test?.[league]; return t ? [[league, t]] : []; });
  if (!tests.length) return null;
  const rows = tests.flatMap(([league, t]) => [{ name: `${league}, all picks`, ...t.picks }, ...t.gaps.map((g) => ({ name: `${league}, model ${gapSize(g)} above break-even`, ...g }))]);
  return (
    <section><h2>Test against real Kalshi prices</h2>
      <p>Each past game was forecast from what was known before it, then the rule this app uses was applied to the prices Kalshi showed {tests[0][1].hours} hours before the start. A pick pays off when <b>Won</b> is higher than <b>Needed to break even</b>, which includes fees.</p>
      <Table label="Past picks at real prices" rows={rows} columns={[
        { name: "Picks", cell: (r) => r.name, wide: true }, { name: "Count", cell: (r) => commas(r.picks), by: (r) => r.picks, num: true }, { name: "Games", cell: (r) => commas(r.games), by: (r) => r.games, num: true }, { name: "Model said", cell: (r) => pct(r.model, 1), by: (r) => r.model, num: true },
        { name: "Low end", cell: (r) => pct(r.low, 1), by: (r) => r.low, num: true }, { name: "Needed to break even", cell: (r) => pct(r.needed, 1), by: (r) => r.needed, num: true }, { name: "Won", cell: (r) => pct(r.won, 1), by: (r) => r.won, num: true },
        { name: "Give or take", cell: (r) => pct(r.se, 1), by: (r) => r.se, num: true },
      ]} />
      {tests.map(([league, t]) => <p key={league} className="quiet">{league}: {commas(t.games)} games, {t.period}. Kalshi's own prices were {t.market_brier < t.model_brier ? "closer" : "further off"} than the model (average squared error {fixed(t.market_brier, 3)} against {fixed(t.model_brier, 3)}, over {commas(t.contracts)} contracts).</p>)}
      <Expander title="By market"><PastMarkets tests={tests} /></Expander>
      <p className="quiet">Kalshi's history has prices but not how many contracts were on offer, so this shows win rates and no past returns.</p>
    </section>
  );
}

export const PastMarkets = ({ tests }: { tests: readonly [string, PriceTest][] }) => (
  <>
    <Table label="Past picks by market" rows={tests.flatMap(([league, t]) => Object.entries(t.families).map(([name, r]) => ({ name: `${league} ${name.replaceAll("_", " ")}`, ...r })))} columns={[
      { name: "Market", cell: (r) => r.name }, { name: "Count", cell: (r) => commas(r.picks), by: (r) => r.picks, num: true }, { name: "Needed to break even", cell: (r) => pct(r.needed, 1), by: (r) => r.needed, num: true },
      { name: "Won", cell: (r) => pct(r.won, 1), by: (r) => r.won, num: true }, { name: "Give or take", cell: (r) => pct(r.se, 1), by: (r) => r.se, num: true }, { name: "Beats the price", cell: (r) => (r.proven ? "Yes" : "Not shown") },
    ]} />
    <p className="quiet">A market counts as beating the price only with 50 or more picks in 30 or more games, and only if the result holds up after allowing for luck across this many markets. Then its picks can be labeled Buy without a sportsbook check.</p>
  </>
);

/** Forecasts on games the model was not tuned on. */
export function Backtest({ past }: { past: CalibrationRecord }) {
  const { reliability, periods, closing_line, disagreement } = past, c = closing_line?.NFL, gaps = (disagreement?.NFL ?? []).filter((r) => r.actual !== undefined && r.actual !== null);
  if (!reliability || !periods) return <Notice icon="info">No backtest on file. Run <code>npm run calibrate</code>.</Notice>;
  return (
    <section><h2>Forecasts on games after the training period</h2>
      <div className="pair">{["NFL", "NBA"].filter((league) => periods[league]).map((league) => {
        const p = periods[league];
        return <div key={league}><p><b>{league}</b>: {commas(p.test_games)} games, {commas(p.test_lines)} lines</p><ReliabilityChart label={`${league} forecasts`} rows={reliability[league]}><p className="quiet">Tuned on {p.tuned_on}. Tested on {p.tested_on}.</p></ReliabilityChart></div>;
      })}</div>
      {c && <><h3>Against sportsbook closing lines <span className="quiet">(lower is better, {c.games} NFL games)</span></h3>
        <Table label="Errors beside sportsbook closing lines" rows={[
          ["Winner (average squared error)", fixed(c.model_brier, 4), fixed(c.book_brier, 4)], ["Margin (typical miss, points)", fixed(c.model_margin_rmse, 2), fixed(c.book_margin_rmse, 2)],
          ["Total (typical miss, points)", fixed(c.model_total_rmse, 2), fixed(c.book_total_rmse, 2)],
        ]} columns={[{ name: "Error", cell: (r) => r[0] }, { name: "This model", cell: (r) => r[1], num: true }, { name: "Sportsbooks", cell: (r) => r[2], num: true }]} /></>}
      {gaps.length > 0 && <><h3>When the model disagreed with sportsbooks <span className="quiet">(NFL game lines, {disagreement!.seasons})</span></h3>
        <Table label="Bets where the model and sportsbooks disagreed" rows={gaps} columns={[
          { name: "Model higher by", cell: (r) => `${fixed(100 * r.gap, 0)}+ points`, by: (r) => r.gap }, { name: "Bets", cell: (r) => commas(r.bets), by: (r) => r.bets, num: true }, { name: "Model said", cell: (r) => pct(r.model, 1), by: (r) => r.model ?? null, num: true },
          { name: "Sportsbooks said", cell: (r) => pct(r.book, 1), by: (r) => r.book ?? null, num: true }, { name: "Happened", cell: (r) => pct(r.actual, 1), by: (r) => r.actual ?? null, num: true },
        ]} /></>}
      <Expander title="By market"><Families past={past} /></Expander>
    </section>
  );
}

export function Families({ past }: { past: CalibrationRecord }) {
  const rows = Object.entries(past.families ?? {}).flatMap(([name, f]) => (f.test_forecast === undefined ? [] : [{ name: name.replaceAll(":", " ").replaceAll("_", " "), ...f }]));
  return (
    <Table label="Forecasts by market" rows={rows} columns={[
      { name: "Market", cell: (r) => r.name }, { name: "Games", cell: (r) => commas(r.test_games!), by: (r) => r.test_games!, num: true }, { name: "Lines", cell: (r) => commas(r.test_lines!), by: (r) => r.test_lines!, num: true },
      { name: "Average forecast", cell: (r) => pct(r.test_forecast, 1), by: (r) => r.test_forecast!, num: true }, { name: "Happened", cell: (r) => pct(r.test_actual, 1), by: (r) => r.test_actual!, num: true }, { name: "Squared error", cell: (r) => fixed(r.test_brier!, 4), by: (r) => r.test_brier!, num: true },
      { name: "Error of always guessing the average", cell: (r) => fixed(r.test_baseline!, 4), by: (r) => r.test_baseline!, num: true }, { name: "Added to ranges", cell: (r) => pct(r.error, 1), by: (r) => r.error ?? null, num: true },
    ]} />
  );
}
