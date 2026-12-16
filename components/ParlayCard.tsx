"use client";
/** Two or three bets together: quoted by a venue, or an idea nobody is offering. */
import { cents, pct, quotedAt } from "@/lib/display";
import { VENUES } from "@/lib/feeds/base";
import { commas } from "@/lib/format";
import { parlayLimit, parlayScope, type Evaluation, type ParlayData } from "@/lib/results";
import type { Settings } from "@/lib/settings";
import { Figures, Out, RangeBar, type Figure } from "./ui";

export function ParlayCard({ parlay: p, settings }: { parlay: ParlayData; settings: Settings }) {
  const { joint: j, evaluation, listing } = p, ev = evaluation?.avgPrice != null ? evaluation : null;
  return (
    <article className="card">
      <p><b>{p.label}</b> · {p.legs.length} legs · {parlayScope(p)}</p>
      <ul>
        {p.legs.map((x, i) => <li key={i}>{x.text} <span className="quiet">({x.game.title}, {pct(x.p)} on its own)</span>{x.listing && <> <Out href={x.listing.url}>{VENUES[x.listing.venue]}</Out></>}</li>)}
      </ul>
      {!j ? <p className="quiet">No joint chance: {p.reason}.</p> : (
        <>
          <Figures of={figures(p, ev, settings, {
            label: "All legs win", value: pct(j.p), note: `${pct(j.low)} to ${pct(j.high)}`, help: `Range ${pct(j.low)} to ${pct(j.high)}. Multiplying the legs would give ${pct(j.product)}.`,
          })} />
          <RangeBar low={j.low} p={j.p} high={j.high} need={ev?.breakEven ?? null} />
          <p><b>Biggest dependency:</b> {j.dependency}.</p>
          {ev && p.reason && <p><b>{p.label === "Buy" || p.label === "Model lead" ? "Check against the legs" : "Why not"}:</b> {p.reason}.</p>}
          {listing && <p className="quiet">Kalshi combo {listing.market_id}. Quoted {quotedAt(listing.quote)}. If any leg is voided, Kalshi settles the whole combo at its own fair price.</p>}
        </>
      )}
    </article>
  );
}

function figures(p: ParlayData, ev: Evaluation | null, settings: Settings, wins: Figure): Figure[] {
  if (ev) {
    return [
      { label: "Price now", value: cents(ev.avgPrice), note: `${cents(ev.allIn)} with fees`, help: `${cents(ev.allIn)} each with fees for ${commas(ev.qty)} contracts.` },
      { label: "Buy up to", value: cents(p.worth), help: "Above this price, pass." }, wins, { label: "Break-even", value: pct(ev.breakEven) },
      { label: p.label === "Buy" ? "Expected net" : "Net if the model is right", value: cents(ev.net, true), note: `${cents(ev.netLow, true)} at the low end`, help: `Per $1 contract after fees. ${cents(ev.netLow, true)} at the low end of the range.` },
    ];
  }
  const strict = settings.require_support, limit = parlayLimit(p, strict);
  return [
    {
      label: "Highest price worth considering", value: limit === null ? "Nothing" : cents(limit),
      help: strict ? "Takes each leg at what it sells for alone and adds the simulated link between them. Above this, only the model would call it a good price." : "On the model's numbers, at the low end of the range.",
    },
    { label: "If the model is right", value: cents(p.worth), help: "The same limit using the model's own chance for each leg, at the low end of its range." }, wins,
  ];
}
