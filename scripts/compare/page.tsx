/** The page as lines of text, part by part, to set beside what Streamlit would have shown. */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Compare, FeedTable, Forecast, HeadToHead, LineupChanges, Players, Sources } from "../../components/Matchup";
import { ParlayCard } from "../../components/ParlayCard";
import { Evidence, PickTable } from "../../components/PickCard";
import { BucketTable } from "../../components/ReliabilityChart";
import { IDEA_CARDS, LEAD_CARDS, Results, SetAside } from "../../components/Results";
import { Scanner, WhichGame } from "../../components/Scanner";
import { SettingsForm } from "../../components/SettingsForm";
import { Backtest, Families, PastMarkets, PastPrices, SavedPicks } from "../../components/TrackRecord";
import { count } from "../../lib/display";
import { feeds, type Scan } from "../../lib/flow";
import { fixed, round } from "../../lib/format";
import type { CalibrationRecord } from "../../lib/models/common";
import { bestPrice, shown, type ResolvedLine } from "../../lib/results";
import type { Settings } from "../../lib/settings";
import { fmtEt } from "../../lib/time";
import type { TrackRecord } from "../../lib/track";

// -- reading the markup -------------------------------------------------------------------------
interface Node {
  tag: string;
  attrs: Record<string, string>;
  inside: (Node | string)[];
}
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'" };
const unescaped = (text: string): string => text.replace(/&(amp|lt|gt|quot|#x27);/g, (_, name) => ENTITIES[name]);

/** React writes tidy markup, so a few lines are enough to read it back. */
function parse(html: string): Node {
  const top: Node = { tag: "", attrs: {}, inside: [] }, open = [top];
  for (const [, close, tag, attrs, alone, text] of html.matchAll(/<(\/?)(\w+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
    if (text !== undefined) open.at(-1)!.inside.push(unescaped(text));
    else if (close) open.pop();
    else {
      const node: Node = { tag, attrs: Object.fromEntries([...attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map(([, name, value = ""]) => [name, unescaped(value)])), inside: [] };
      open.at(-1)!.inside.push(node);
      if (!alone) open.push(node);
    }
  }
  if (open.length !== 1) throw new Error("The markup did not close");
  return top;
}

const tidy = (text: string): string => text.replace(/\s+/g, " ").trim();
const textOf = (n: Node | string): string => (typeof n === "string" ? n : n.inside.map(textOf).join(""));
const find = (n: Node, tag: string): Node[] => n.inside.flatMap((x) => (typeof x === "string" ? [] : x.tag === tag ? [x] : find(x, tag)));
const numbersIn = (text: string): string[] => text.match(/[\d,.]*\d/g) ?? [];
const BLOCKS = new Set(["p", "div", "li", "ul", "dl", "dt", "dd", "h1", "h2", "h3", "section", "article", "header", "figure", "details", "summary", "button", "label", "fieldset", "legend", "form"]);

/** Text by the heading it is folded under, named the way python_side.py names them. The empty name is the open page. */
export type Parts = Map<string, string[]>;
/** The addresses behind a row whose name or prices are links, by the row's text. */
const links = new Map<string, Set<string>>();

/**
 * What a reader sees, a line for each block and each table row.
 *
 * A note behind a question mark follows the line it belongs to, and a button's address follows the button. Controls show
 * what they offer, with [x] on what is chosen.
 */
function linesOf(element: ReactElement): Parts {
  const parts: Parts = new Map([["", []]]), notes: string[] = [];
  let out = parts.get("")!, line = "";
  const say = (text: string) => { if (tidy(text)) out.push(tidy(text)); };
  const end = () => { say(line); out.push(...notes.splice(0)); line = ""; };
  const helpIn = (n: Node) => find(n, "span").filter((x) => x.attrs.class === "help").map((x) => tidy(textOf(x.inside[1])));

  const row = (n: Node): void => {
    // Streamlit's link columns hold an address, so a link shows where it goes. A name or a price stays what it is, and its address is kept aside.
    const cells = n.inside as Node[], aside = (c: Node, a: Node) => c === cells[0] || /¢|^listed$/.test(textOf(a)), kept = cells.flatMap((c) => find(c, "a").filter((a) => aside(c, a)));
    const cell = (c: Node) => { const [link] = find(c, "a"), [button] = find(c, "button"); return link && !aside(c, link) ? link.attrs.href : tidy(textOf(button ?? c)).replace(/^listed$/, ""); };
    const text = cells.map(cell).join(" | ");
    if (kept.length) links.set(text, new Set([...(links.get(text) ?? []), ...kept.map((a) => a.attrs.href)]));
    out.push(text, ...cells.flatMap(helpIn));
  };
  /** A label, its number and what is behind the question mark. The small print under it must say nothing new. */
  const figure = (n: Node): void => {
    const [label, value, small] = n.inside as Node[], help = helpIn(label), extra = numbersIn(textOf(small)).filter((x) => !numbersIn(help.join(" ")).includes(x));
    if (extra.length) throw new Error(`"${textOf(small)}" is not in "${help}"`);
    out.push(textOf(label.inside[0]), textOf(value), ...help);
  };

  const read = (n: Node | string): void => {
    if (typeof n === "string") { line += n; return; }
    const { tag, attrs } = n;
    if (attrs.class === "help") notes.push(tidy(textOf(n.inside[1])));
    else if (attrs.class === "range") { end(); out.push(attrs["aria-label"]); }
    else if (attrs.class === "figures") { end(); (n.inside as Node[]).forEach(figure); }
    else if (attrs.class === "tags") (n.inside as Node[]).forEach((li) => say(textOf(li.inside[0])));
    else if (tag === "details") {
      const [summary, inside] = n.inside as Node[], title = tidy(textOf(summary)), here = out;
      end();
      out.push(title);
      if (inside) { parts.set(title, (out = parts.get(title) ?? [])); read(inside); out = here; }
    }
    else if (tag === "tr") { end(); row(n); }
    else if (tag === "select") { say(line); line = ""; say(find(n, "option").filter((o) => !("disabled" in o.attrs)).map((o) => ("selected" in o.attrs ? "[x] " : "") + textOf(o)).join("; ")); }
    else if (tag === "textarea") { end(); say(attrs.placeholder); }
    else if (tag === "input" && (attrs.type === "checkbox" || attrs.type === "radio")) line += "checked" in attrs ? "[x] " : "[ ] ";
    else if (tag === "input") { say(line); line = ""; say(attrs["aria-label"] ?? ""); say(attrs.placeholder ?? attrs.value); }
    else if (tag !== "svg") {
      const block = BLOCKS.has(tag) || attrs.class === "button";
      // A question mark can sit beside its label instead of inside it, so a label leaves its notes for the block around it.
      const over = tag === "label" ? () => { say(line); line = ""; } : end;
      if (block) over();
      n.inside.forEach(read);
      if (block) over();
      if (attrs.class === "button" && attrs.href) out.push("-> " + attrs.href);
    }
  };
  read(parse(renderToStaticMarkup(element)));
  end();
  return parts;
}

// -- comparing ----------------------------------------------------------------------------------
/** Lines only one of two texts has, as [first, second] with null for the one without it. */
export function unmatched(a: readonly string[], b: readonly string[]): [string | null, string | null][] {
  // share[i][j] is how many lines a[i..] and b[j..] have in common, in order.
  const [n, m] = [a.length, b.length], share = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1)), out: [string | null, string | null][] = [];
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) share[i][j] = a[i] === b[j] ? share[i + 1][j + 1] + 1 : Math.max(share[i + 1][j], share[i][j + 1]);
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && a[i] === b[j]) { i++; j++; }
    else if (j >= m || (i < n && share[i + 1][j] >= share[i][j + 1])) out.push([a[i++], null]);
    else out.push([null, b[j++]]);
  }
  return out;
}

/** The same number however it is written: '47' and '47.0', '3582' and '3,582'. Each version has its own fingerprint for a forecast's inputs. */
const neutral = (line: string): string =>
  line.split(" | ").map((cell, _, row) => (row.length > 1 && /^-?[\d,]+(\.\d+)?$/.test(cell) ? String(Number(cell.replaceAll(",", ""))) : cell)).join(" | ").replace(/inputs [0-9a-f]{16}/, "inputs");

/** Compare the page as both versions show it. Python gives [part, line] pairs. Gives each part's name, length and unmatched lines. */
export function comparePages(said: readonly [string, string][], here: Parts): { part: string; lines: number; left: [string | null, string | null][] }[] {
  const python: Parts = new Map();
  for (const [part, line] of said) python.set(part, [...(python.get(part) ?? []), line]);
  return [...new Set([...python.keys(), ...here.keys()])].map((part) => {
    let theirs = python.get(part) ?? [], mine = here.get(part) ?? [];
    if (theirs.some((x) => /^(Bet|Feed) \| .* \| Link$/.test(x))) {
      // Streamlit gave the best price's address, or a feed's, in a column at the end. Here the prices and the feed's name are links, so that address must be one of them.
      theirs = theirs.map((x) => {
        const cut = x.lastIndexOf(" | "), [text, href] = [x.slice(0, cut), x.slice(cut + 3)], kept = links.get(text);
        return href === "Link" || (cut > 0 && (href ? kept?.has(href) : !kept)) ? text : x;
      });
      mine = mine.filter((x) => !/^Showing 600 of [\d,]+\. Search for a player, team or stat to see the rest\.$/.test(x));          // Streamlit left rows out without saying so
    }
    return { part, lines: theirs.length, left: unmatched(theirs.map(neutral), mine.map(neutral)) };
  });
}

// -- the parts of the page ----------------------------------------------------------------------
const adder = (out: Parts) => (name: string, element: ReactElement): void => {
  for (const [inside, lines] of linesOf(element)) { const part = [name, inside].filter(Boolean).join(" / "); out.set(part, [...(out.get(part) ?? []), ...lines]); }
};
const nothing = (): void => {};

/** The settings, the box for matchups, and the question about which game is meant. */
export function frontParts(settings: Settings, lines: ResolvedLine[], past: CalibrationRecord): Parts {
  const out: Parts = new Map(), add = adder(out);
  add("", <><SettingsForm settings={settings} onSave={nothing} /><Scanner settings={settings} past={past} />{lines.some((r) => r.status === "choose") && <WhichGame found={{ lines, status: [] }} onChosen={nothing} />}</>);
  return out;
}

export function scanParts(scan: Scan, past: CalibrationRecord): Parts {
  const out: Parts = new Map(), add = adder(out), { singles, leads, far } = shown(scan.games), { settings, ideas } = scan, more = leads.slice(LEAD_CARDS);
  add("", <Results scan={scan} past={past} />);
  for (const x of [...singles, ...leads.slice(0, LEAD_CARDS)]) {
    add("Evidence and rules", <Evidence {...x} />);
    add("Evidence and rules / Venue's own rules", <p>{bestPrice(x.pick).listing.rules}</p>);
  }
  if (more.length) add(count(more.length, "more lead"), <PickTable label="" rows={more} />);
  const aside = `${count(far.length, "lead")} set aside as too far from the price`;
  if (far.length && !out.has(aside)) add(aside, <SetAside rows={far} past={past} settings={settings} />);              // it starts out open when there is nothing above it
  for (const p of ideas.slice(IDEA_CARDS)) add(count(ideas.length - IDEA_CARDS, "more idea"), <ParlayCard parlay={p} settings={settings} />);
  for (const g of scan.games) {
    const { title, start, notes, verified_by, place } = g.game, name = `${title}, ${fmtEt(start)}`;
    add(name, <>{notes.map((x) => <p key={x}>{x}.</p>)}<p>Teams and start time confirmed by {verified_by.join(", ")}. {place}</p></>);
    if (g.error) continue;
    const tabs = { "Compare venues": <Compare game={g} />, "Game forecast": <Forecast game={g} />, Players: <Players game={g} />, "Head to head": <HeadToHead game={g} />, "Lineup changes": <LineupChanges game={g} lineup={scan.lineup} />, Sources: <Sources game={g} /> };
    for (const [tab, panel] of Object.entries(tabs)) add(`${name} / ${tab}`, panel);
    // Streamlit's table rounded a projection to two places and then to one, so 0.952 came out as 0.9.
    const players = out.get(`${name} / Players`)!, first = players.findIndex((x) => x.startsWith("Stat | Projected")) + 1;
    g.players[0].stats.forEach((x, i) => { players[first + i] = players[first + i].replace(` | ${fixed(x.mean, 1)} | `, ` | ${fixed(round(x.mean, 2), 1)} | `); });
    for (const kind of ["Team totals", "Player props"]) add(`${title} / ${kind}`, <Compare game={g} start={kind} />);
  }
  if (scan.games.length) add("What loaded and what is missing", <FeedTable label="" rows={feeds(scan)} />);
  return out;
}

export function trackParts(record: TrackRecord, past: CalibrationRecord): Parts {
  const out: Parts = new Map(), add = adder(out), tests = ["NFL", "NBA"].flatMap((x) => (past.price_test?.[x] ? [[x, past.price_test[x]] as [string, (typeof past.price_test)[string]]] : []));
  add("", <><h2>Your saved picks</h2><button>Grade finished games</button><SavedPicks record={record} /><PastPrices past={past} /><Backtest past={past} /></>);
  for (const rows of [record.forecasts, past.reliability!.NFL, past.reliability!.NBA]) add("Numbers behind the chart", <BucketTable label="" rows={rows} />);
  add("By market", <PastMarkets tests={tests} />);
  add("By market", <Families past={past} />);
  return out;
}
