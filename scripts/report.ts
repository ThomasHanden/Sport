/** A finished scan as text, worded like the Python version's command line. */
import { cents, ended, pct, quotedAt } from "../lib/display";
import { VENUES, whereToFind, type Venue } from "../lib/feeds/base";
import { feeds, type Scan } from "../lib/flow";
import { commas } from "../lib/format";
import { bestPrice, parlayLimit, parlayScope, parlayTitle, shown, type GameResult, type ParlayData, type PickData } from "../lib/results";
import { fmtEt } from "../lib/time";

function pickLines({ game, pick: p }: { game: GameResult; pick: PickData }): string[] {
  const { listing, evaluation: ev } = bestPrice(p), { view } = p;
  return [
    `\n  ${p.text}  (${game.game.title})`,
    `    Price ${cents(ev.avgPrice)}  buy up to ${cents(ev.maxBuy)}  model ${pct(view.p)} (${pct(view.low)} to ${pct(view.high)})  break-even ${pct(ev.breakEven)}  net ${cents(ev.net, true)}`,
    `    Why: ${p.support}.`, ...(p.backing ? [`    Support besides the model: ${p.backing}.`] : []), `    What could make it wrong: ${p.risk}.`,
    `    Where: ${whereToFind(listing)}  ${listing.url}`, `    Quoted ${quotedAt(listing.quote)}`,
  ];
}

function parlayLines(p: ParlayData, strict: boolean): string[] {
  const head = `\n  ${p.label}, ${parlayScope(p).toLowerCase()}: ${parlayTitle(p)}`, { joint: j, evaluation: ev } = p;
  if (!j) return [head, `    No joint chance: ${p.reason}.`];
  const range = `${pct(j.p)} (${pct(j.low)} to ${pct(j.high)})`;
  return [
    head, ...(ev && ev.avgPrice !== null ? [`    Price ${cents(ev.avgPrice)}  buy up to ${cents(p.worth)}  all legs win ${range}  net ${cents(ev.net, true)}`, `    ${p.reason}.`]
      : [`    All legs win ${range}.  Highest price worth considering ${cents(parlayLimit(p, strict))}, or ${cents(p.worth)} if the model is right`]),
    `    Biggest dependency: ${j.dependency}.`,
  ];
}

export function report(scan: Scan): string {
  const out: string[] = [], strict = scan.settings.require_support, { singles, leads, far } = shown(scan.games), of = (label: string) => scan.quoted.filter((p) => p.label === label), buys = of("Buy");
  for (const r of scan.lines) if (r.status === "skipped") out.push(`Skipped ${r.line}: ${ended(r.reason)}`);
  for (const r of scan.lines) if (r.status === "ready" && scan.failed[r.games[0].game_id]) out.push(`Not scanned ${r.line}: ${ended(scan.failed[r.games[0].game_id])}`);
  for (const g of scan.games) {
    const listed = Object.entries(g.listed).map(([venue, n]) => `${VENUES[venue as Venue]} ${commas(n)} markets`).join(", ") || "no markets";
    out.push(`Scanned ${g.game.title}, ${fmtEt(g.game.start)}: ${listed}${g.error ? `; no forecast: ${g.error}` : ""}`);
  }
  out.push("\nBEST BETS", ...singles.flatMap(pickLines), ...buys.flatMap((p) => parlayLines(p, strict)));
  if (!singles.length && !buys.length) out.push("  No qualifying bet");
  if (leads.length) out.push("\nMODEL LEADS (nothing besides the model supports these)", ...leads.flatMap(pickLines));
  if (far.length) {
    out.push("\nSET ASIDE (so far above the price that past picks like them lost)", ...far.map(({ pick: p }) => `  ${p.text}: price ${cents(bestPrice(p).evaluation.avgPrice)}, model ${pct(p.view.p)}`));
  }
  const rest = [...of("Model lead"), ...scan.ideas];
  if (rest.length) out.push("\nPARLAY IDEAS", ...rest.flatMap((p) => parlayLines(p, strict)));
  out.push("\nFEEDS", ...feeds(scan).map((s) => `  ${(s.ok ? "worked" : "missing").padEnd(8)} ${s.name}: ${s.detail}`));
  if (scan.unsaved) out.push(`\nNOT SAVED: ${ended(scan.unsaved)}`);
  return out.join("\n");
}
