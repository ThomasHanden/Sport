"use client";
/** Everything about one game: both venues side by side, the forecast, the players and where the data came from. */
import { useDeferredValue, useMemo, useState } from "react";
import { STATS } from "@/lib/contracts";
import { cents, centsCell, ended, pct } from "@/lib/display";
import { VENUES, type FeedStatus, type Venue } from "@/lib/feeds/base";
import type { Lineup } from "@/lib/flow";
import { capitalize, commas, fixed, general, round } from "@/lib/format";
import { pastGames, windows } from "@/lib/log";
import type { GameResult, MarketPrice, MarketRow, Meeting, PlayerCard } from "@/lib/results";
import { fmtEt, longDay } from "@/lib/time";
import { PastGames } from "./PickCard";
import { Expander, Figures, Notice, Out, Select, Several, Table, Tabs, type Column } from "./ui";

interface Props {
  game: GameResult;
  lineup: Lineup;
  /** Scan again with players marked in or out. Missing while a scan is running. */
  onLineup?: (lineup: Lineup) => void;
}
export function Matchup({ game: g, lineup, onLineup }: Props) {
  const { game } = g;
  return (
    <Expander title={`${game.title}, ${fmtEt(game.start)}`}>
      {game.notes.map((note) => <p key={note} className="quiet">{note}.</p>)}
      <p className="quiet">Teams and start time confirmed by {game.verified_by.join(", ")}. {game.place}</p>
      {g.error ? <Notice icon="alert" warn>No forecast: {ended(g.error)}</Notice> : (
        <Tabs label={game.title} tabs={[
          ["Compare venues", <Compare key="c" game={g} />], ["Game forecast", <Forecast key="f" game={g} />], ["Players", <Players key="p" game={g} />], ["Head to head", <HeadToHead key="h" game={g} />],
          ["Lineup changes", <LineupChanges key="l" game={g} lineup={lineup} onLineup={onLineup} />], ["Sources", <Sources key="s" game={g} />],
        ]} />
      )}
    </Expander>
  );
}

// -- both venues side by side -------------------------------------------------------------------
const KINDS: Record<string, (row: MarketRow) => boolean> = {
  "Game lines": ({ bet: { prop: { kind } } }) => kind === "winner" || kind === "margin" || kind === "total", "Team totals": ({ bet }) => bet.prop.kind === "team_total", "Player props": ({ bet }) => bet.prop.kind === "player",
};
/** Rows drawn at once. */
const MAX_ROWS = 600;
const PLACE: Record<string, number> = { winner: 0, margin: 1, total: 2, team_total: 3 };

/** Compare two lists of values, first by the first value, then the second and so on. */
function inTurn(a: readonly (number | string | boolean)[], b: readonly (number | string | boolean)[]): number {
  const i = a.findIndex((x, k) => x !== b[k]);
  return i < 0 ? 0 : a[i] < b[i] ? -1 : 1;
}

/** Contracts of one kind, optionally only those with some words in them or on sale at two venues. */
export function contracts(g: GameResult, kind: string, find: string, both: boolean): MarketRow[] {
  const words = find.trim().toLowerCase(), rows = g.markets.filter((m) => KINDS[kind](m) && m.text.toLowerCase().includes(words) && (!both || new Set(m.prices.map((x) => x.venue)).size > 1));
  // Props go by player. For the rest the most even lines come first, with both sides of each together.
  const key = ({ p, bet: { prop, yes } }: MarketRow) => kind === "Player props" ? [g.names[prop.subject] ?? "", prop.stat, prop.threshold, !yes] : [PLACE[prop.kind], prop.subject, round(Math.abs(p - 0.5), 2), prop.threshold, !yes];
  return rows.map((row) => ({ row, at: key(row) })).sort((a, b) => inTurn(a.at, b.at)).map((x) => x.row);
}

export function Compare({ game: g, start = "Game lines" }: { game: GameResult; start?: string }) {
  const [kind, setKind] = useState(start), [find, setFind] = useState(""), [both, setBoth] = useState(false), words = useDeferredValue(find);
  const rows = useMemo(() => contracts(g, kind, words, both), [g, kind, words, both]), venues = (Object.keys(VENUES) as Venue[]).filter((v) => v in g.links);
  const at = (m: MarketRow, venue: Venue) => m.prices.filter((x) => x.venue === venue).reduce<MarketPrice | null>((a, b) => (a && (a.allIn || 9) <= (b.allIn || 9) ? a : b), null);
  const cheaper = (m: MarketRow) => {
    const costs = venues.flatMap((v) => { const cost = at(m, v)?.allIn ?? null; return cost === null ? [] : [{ v, cost }]; });
    return costs.length > 1 ? VENUES[costs.reduce((a, b) => (b.cost < a.cost ? b : a)).v] : "";
  };
  return (
    <>
      <div className="row">
        <fieldset className="pills"><legend className="hidden">Markets</legend>
          {Object.keys(KINDS).map((k) => <label key={k}><input type="radio" name={`kind${g.game.game_id}`} checked={k === kind} onChange={() => setKind(k)} />{k}</label>)}
        </fieldset>
        <input type="search" aria-label="Find" placeholder="Player, team or stat" value={find} onChange={(e) => setFind(e.target.value)} />
        {venues.length > 1 && <label className="check"><input type="checkbox" checked={both} onChange={(e) => setBoth(e.target.checked)} />On both venues</label>}
      </div>
      {!rows.length ? <Notice icon="info">No markets match.</Notice> : (<>
        <Table label={`${kind} on each venue`} rows={rows.slice(0, MAX_ROWS)} columns={[
          { name: "Bet", cell: (m) => m.text, wide: true }, { name: "Model", cell: (m) => pct(m.p), by: (m) => m.p, num: true },
          { name: "Range", cell: (m) => `${fixed(100 * m.low, 0)} to ${fixed(100 * m.high, 0)}%`, by: (m) => m.low, num: true },
          ...venues.map((v): Column<MarketRow> => ({
            name: VENUES[v], by: (m) => at(m, v)?.allIn ?? null, num: true, cell: (m) => { const x = at(m, v); return x && <Out href={g.pages[x.page]}>{x.allIn === null ? "listed" : `${cents(x.average)} (${cents(x.allIn)})`}</Out>; },
          })),
          ...(venues.length > 1 ? [{ name: "Cheaper at", cell: cheaper }] : []), { name: "Buy up to", cell: (m) => centsCell(m.buyUpTo), by: (m) => m.buyUpTo, num: true }, { name: "Verdict", cell: (m) => m.verdict },
        ]} />
        {rows.length > MAX_ROWS && <p className="quiet">Showing {MAX_ROWS} of {commas(rows.length)}. Search for a player, team or stat to see the rest.</p>}
        <p className="quiet">Prices are per contract, with fees in brackets. Each row is one exact contract: same line, period, overtime and sit-out rules. Contracts that settle differently get their own rows. 'Top price only' means the full order book was not checked.</p>
      </>)}
    </>
  );
}

// -- the forecast -------------------------------------------------------------------------------
export function Forecast({ game: { game, outlook: o, bookLines, bookNotes } }: { game: GameResult }) {
  if (!o) return null;
  return (
    <>
      <Figures of={[
        { label: "Projected score", value: `${game.home.code} ${fixed(o.home, 0)}, ${game.away.code} ${fixed(o.away, 0)}` },
        { label: `${game.home.nickname} win`, value: pct(o.win.p), note: `${pct(o.win.low)} to ${pct(o.win.high)}`, help: `Range ${pct(o.win.low)} to ${pct(o.win.high)}` }, { label: "Projected total", value: fixed(o.total, 1) },
      ]} />
      <ul>{o.drivers.map(([name, text]) => <li key={name}><b>{name}:</b> {text}</li>)}</ul>
      <Table label="How both teams have been scoring" rows={o.form} columns={[
        { name: "Team", cell: (r) => r.team }, { name: "Games", cell: (r) => r.games }, { name: "Record", cell: (r) => r.record }, { name: "Scored", cell: (r) => fixed(r.scored, 1), by: (r) => r.scored, num: true },
        { name: "Allowed", cell: (r) => fixed(r.allowed, 1), by: (r) => r.allowed, num: true }, { name: "Average margin", cell: (r) => fixed(r.margin, 1), by: (r) => r.margin, num: true },
        { name: "Average total", cell: (r) => fixed(r.total, 1), by: (r) => r.total, num: true },
      ]} />
      {bookLines.length > 0 && <p><b>Sportsbook benchmark</b> (never an input to the forecast): {bookLines.map((b) => `${b.line} = ${pct(b.prob)} with the margin removed`).join("; ")}.</p>}
      {bookNotes.map((note) => <p key={note} className="quiet">{note}</p>)}
      <p className="quiet">Model {o.version}, seed {o.seed}, inputs {o.inputs}. The same inputs and seed always give the same forecast.</p>
    </>
  );
}

// -- players ------------------------------------------------------------------------------------
/** Stats with nothing to count, so there is no line to check. */
const YES_OR_NO = ["double_double", "triple_double"];
const named = (stat: string): string => capitalize(STATS[stat] ?? stat);

export function Players({ game: g }: { game: GameResult }) {
  const [id, setId] = useState(g.players[0]?.id), player = g.players.find((p) => p.id === id);
  if (!player) return null;
  return (
    <>
      <Select label="Player" value={player.id} options={g.players.map((p) => ({ value: p.id, name: `${p.name} (${p.team})` }))} onChange={setId} />
      {player.status && <p className="quiet">{player.status}. The model puts the chance to play at {pct(player.play)}.</p>}
      <p><b>Opportunity first:</b> {player.opportunity}.</p>
      <Table label={`What the model projects for ${player.name}`} rows={player.stats} columns={[
        { name: "Stat", cell: (s) => named(s.stat) }, { name: "Projected", cell: (s) => fixed(s.mean, 1), by: (s) => s.mean, num: true }, { name: "Low (1 in 10)", cell: (s) => general(s.low), by: (s) => s.low, num: true },
        { name: "High (1 in 10)", cell: (s) => general(s.high), by: (s) => s.high, num: true },
      ]} />
      <CheckLine key={player.id} player={player} season={g.outlook?.season ?? 0} />
    </>
  );
}

/** The model's chance for any line on a player, with how often past games reached it. */
function CheckLine({ player, season }: { player: PlayerCard; season: number }) {
  const stats = player.stats.filter((s) => !YES_OR_NO.includes(s.stat)), [name, setName] = useState(stats[0]?.stat), [typed, setTyped] = useState<string | null>(null), stat = stats.find((s) => s.stat === name);
  if (!stat) return null;
  const text = typed ?? String(Math.max(round(stat.mean), 1)), line = Math.round(Number(text)), [p, low, high] = stat.chances[Math.min(line, stat.chances.length) - 1] ?? [], log = pastGames(player.games, stat, line);
  return (
    <>
      <div className="row">
        <Select label="Check a line" value={stat.stat} options={stats.map((s) => ({ value: s.stat, name: named(s.stat) }))} onChange={(x) => { setName(x); setTyped(null); }} />
        <div className="field"><label>This many or more<input type="number" min={1} max={600} value={text} onChange={(e) => setTyped(e.target.value)} /></label></div>
      </div>
      {p === undefined ? <p className="quiet">Enter a whole number from 1 to 600.</p> : <p>Model: <b>{pct(p)}</b> ({pct(low)} to {pct(high)}) for {line} or more.</p>}
      {p !== undefined && log.length > 0 && <PastGames windows={windows(log, season, stat.role)} log={log} role={stat.role} />}
    </>
  );
}

// -- head to head -------------------------------------------------------------------------------
export function HeadToHead({ game: { head } }: { game: GameResult }) {
  if (!head) return null;
  const { rows } = head, nfl = rows.some((r) => r.quarterbacks !== undefined);
  // Who was there: the quarterbacks and coaches for football, the share of tonight's minutes for basketball.
  const people: Column<Meeting>[] = nfl ? [{ name: "Quarterbacks (away / home)", cell: (r) => r.quarterbacks }, { name: "Head coaches (away / home)", cell: (r) => r.coaches }]
    : [{ name: "Tonight's minutes that were there", cell: (r) => pct(r.overlap), by: (r) => r.overlap ?? null, num: true }];
  return (
    <>
      <p>{head.summary}.</p>
      {rows.length > 0 && <p className="quiet">{head.same}.</p>}
      {rows.length > 0 && <Table label="Past meetings" rows={[...rows].reverse()} columns={[{ name: "Date", cell: (r) => longDay(r.ts), by: (r) => r.ts }, { name: "Score", cell: (r) => `${r.away} ${r.as}, ${r.home} ${r.hs}` }, ...people]} />}
    </>
  );
}

// -- lineups ------------------------------------------------------------------------------------
export function LineupChanges({ game: g, lineup, onLineup }: Props) {
  const ids = new Set(g.roster.map((r) => r.id)), marked = (as: string) => g.roster.flatMap((r) => (lineup[r.id] === as ? [r.id] : []));
  const [out, setOut] = useState(() => marked("out")), [playing, setPlaying] = useState(() => marked("active")), doubts = [...g.uncertain, ...g.unlisted], names = g.roster.map((r) => ({ value: r.id, name: `${r.name} (${r.team})` }));
  /** What other games were told stays as it is. */
  const rescan = () => onLineup?.({ ...Object.fromEntries(Object.entries(lineup).filter(([id]) => !ids.has(id))), ...Object.fromEntries(playing.map((id) => [id, "active"])), ...Object.fromEntries(out.map((id) => [id, "out"])) });
  return (
    <>
      {!doubts.length ? <p className="quiet">No regular is listed as uncertain.</p> : (
        <Table label="Players in doubt" rows={doubts} columns={[
          { name: "Player", cell: (u) => u.name }, { name: "Team", cell: (u) => u.team }, { name: "Status", cell: (u) => u.status }, { name: "Props", cell: (u) => capitalize(u.props || "open") },
          { name: "Chance to play used", cell: (u) => pct(u.play), by: (u) => u.play, num: true }, { name: "Note", cell: (u) => u.note, wide: true },
        ]} />
      )}
      <form onSubmit={(e) => { e.preventDefault(); rescan(); }}>
        <div className="row"><Several label="Mark as out" options={names} chosen={out} onChange={setOut} /><Several label="Mark as playing" options={names} chosen={playing} onChange={setPlaying} /></div>
        <button className="button" disabled={!onLineup}>Rescan with these changes</button>
      </form>
    </>
  );
}

// -- sources ------------------------------------------------------------------------------------
export const FeedTable = ({ label, rows }: { label: string; rows: readonly FeedStatus[] }) => (
  <Table label={label} rows={rows} columns={[
    { name: "Feed", cell: (s) => (s.url ? <Out href={s.url}>{s.name}</Out> : s.name), by: (s) => s.name, wide: true }, { name: "Status", cell: (s) => (!s.ok ? "Missing" : s.stale ? "Old copy" : "Worked") }, { name: "Detail", cell: (s) => s.detail, wide: true }, { name: "Used for", cell: (s) => s.used_for, wide: true },
    { name: "Source updated", cell: (s) => (s.source_updated_at === null ? "" : fmtEt(s.source_updated_at)), by: (s) => s.source_updated_at },
    { name: "Fetched", cell: (s) => (s.fetched_at === null ? "" : fmtEt(s.fetched_at, { date: false })), by: (s) => s.fetched_at },
  ]} />
);

export function Sources({ game: g }: { game: GameResult }) {
  return (
    <>
      <FeedTable label={`Data behind ${g.game.title}`} rows={g.status} />
      {(Object.entries(g.unsupported) as [Venue, Record<string, number>][]).map(([venue, reasons]) => {
        const left = Object.entries(reasons);
        return left.length > 0 && <p key={venue} className="quiet">{VENUES[venue]} markets left out: {left.map(([why, n]) => `${why} (${commas(n)})`).join("; ")}.</p>;
      })}
    </>
  );
}
