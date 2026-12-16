"use client";
/** The small parts every screen is built from. */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { pct } from "@/lib/display";
import { fixed } from "@/lib/format";

// -- icons --------------------------------------------------------------------------------------
const RING = "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13";
const DRAWN = {
  check: `${RING}M5 8.3l2.1 2.1L11 6`, skip: `${RING}M5 8h6`, none: `${RING}M3.6 12.4l8.8-8.8`, info: `${RING}M8 7.4v3.5M8 5v.1`,
  alert: "M8 2 1.6 13.4h12.8zM8 6.5v3.1M8 11.4v.1", swap: "M2.5 5.5h10L9.9 2.9M13.5 10.5h-10l2.6 2.6",
} as const;
export type IconName = keyof typeof DRAWN;
export const Icon = ({ name }: { name: IconName }) => <svg className="icon" viewBox="0 0 16 16" aria-hidden="true"><path d={DRAWN[name]} /></svg>;
export const Spinner = () => <span className="spinner" aria-hidden="true" />;

/** A message set apart from the text around it. */
export const Notice = ({ icon, warn = false, children }: { icon: IconName; warn?: boolean; children: ReactNode }) =>
  <div className={warn ? "notice warn" : "notice"} role={warn ? "alert" : undefined}><Icon name={icon} /><div>{children}</div></div>;

/** A link to a venue or a source, opened beside the app. */
export const Out = ({ href, className, children }: { href: string; className?: string; children: ReactNode }) =>
  <a href={href} className={className} target="_blank" rel="noopener noreferrer">{children}</a>;

// -- explanations on hover ----------------------------------------------------------------------
const TIP_WIDTH = 264;

/** Where to put a note about something, so it stays on the screen. */
export function beside(box: DOMRect): CSSProperties {
  const left = Math.max(8, Math.min(box.left + box.width / 2 - TIP_WIDTH / 2, innerWidth - TIP_WIDTH - 8));
  return box.bottom + 130 > innerHeight ? { left, bottom: innerHeight - box.top + 6 } : { left, top: box.bottom + 6 };
}

/** A question mark that explains what is next to it, on hover, focus or tap. */
export function Help({ about, children }: { about: string; children: ReactNode }) {
  const id = useId(), button = useRef<HTMLButtonElement>(null), [at, setAt] = useState<CSSProperties | null>(null);
  const show = () => setAt(beside(button.current!.getBoundingClientRect())), hide = () => setAt(null);
  useEffect(() => {
    if (!at) return;
    addEventListener("scroll", hide, { capture: true, passive: true });
    return () => removeEventListener("scroll", hide, { capture: true });
  }, [at]);
  return (
    <span className="help">
      <button ref={button} type="button" aria-label={`About ${about}`} aria-describedby={id} onPointerEnter={show} onPointerLeave={hide} onFocus={show} onBlur={hide} onClick={show}
        onKeyDown={(e) => { if (e.key === "Escape") hide(); }}>?</button>
      <span role="tooltip" id={id} className="tip" hidden={!at} style={at ?? undefined}>{children}</span>
    </span>
  );
}

// -- numbers ------------------------------------------------------------------------------------
export interface Figure {
  label: string;
  value: string;
  /** A second number worth seeing without asking. */
  note?: string;
  help?: string;
}
export const Figures = ({ of }: { of: Figure[] }) => (
  <dl className="figures">
    {of.map(({ label, value, note, help }) => <div key={label}><dt>{label}{help && <Help about={label}>{help}</Help>}</dt><dd>{value}</dd><dd className="quiet">{note}</dd></div>)}
  </dl>
);

const across = (x: number): string => `${fixed(100 * Math.min(Math.max(x, 0), 1), 1)}%`;

/** The model's range as a band, its forecast as a dot and the break-even chance as a dashed line, from 0% to 100%. */
export function RangeBar({ low, p, high, need }: { low: number; p: number; high: number; need: number | null }) {
  return (
    <div className="range" role="img" aria-label={`Model ${pct(p)}, range ${pct(low)} to ${pct(high)}${need === null ? "" : `, break-even ${pct(need)}`}`}>
      <i className="track" />
      <i className="band" style={{ left: across(low), width: across(Math.max(high - low, 0.004)) }} />
      <i className="dot" style={{ left: across(p) }} title={`Model ${pct(p)}`} />
      {need !== null && <><i className="need" style={{ left: across(need) }} /><span style={need > 0.5 ? { right: `calc(100% - ${across(need)} + 5px)` } : { left: `calc(${across(need)} + 5px)` }}>break-even {pct(need)}</span></>}
    </div>
  );
}

// -- folding and tabs ---------------------------------------------------------------------------
/** Something to open. What is inside isn't drawn until then, unless `lazy` is off. Opens by itself if a field inside needs fixing. */
export function Expander({ title, open = false, lazy = true, children }: { title: ReactNode; open?: boolean; lazy?: boolean; children: ReactNode }) {
  const [seen, setSeen] = useState(open || !lazy);
  return (
    <details className="expander" open={open} onToggle={(e) => { if (e.currentTarget.open) setSeen(true); }} onInvalidCapture={(e) => { e.currentTarget.open = true; }}>
      <summary>{title}</summary>{seen && <div className="inside">{children}</div>}
    </details>
  );
}

/** One panel at a time. A panel is drawn when first opened, then keeps its state. */
export function Tabs({ label, tabs }: { label: string; tabs: readonly (readonly [name: string, panel: ReactNode])[] }) {
  const id = useId(), [active, setActive] = useState(0), [seen, setSeen] = useState<ReadonlySet<number>>(new Set([0])), row = useRef<HTMLDivElement>(null);
  const open = (i: number) => { setActive(i); setSeen((old) => new Set(old).add(i)); };
  const onKeyDown = (e: KeyboardEvent) => {
    const to = { ArrowRight: active + 1, ArrowLeft: active - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const i = (to + tabs.length) % tabs.length;
    open(i);
    (row.current!.children[i] as HTMLElement).focus();
  };
  return (
    <>
      <div ref={row} className="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {tabs.map(([name], i) => <button key={name} type="button" role="tab" id={`${id}t${i}`} aria-controls={`${id}p${i}`} aria-selected={i === active} tabIndex={i === active ? 0 : -1} onClick={() => open(i)}>{name}</button>)}
      </div>
      {tabs.map(([name, panel], i) => <div key={name} role="tabpanel" id={`${id}p${i}`} aria-labelledby={`${id}t${i}`} hidden={i !== active}>{seen.has(i) && panel}</div>)}
    </>
  );
}

// -- tables -------------------------------------------------------------------------------------
export interface Column<T> {
  name: string;
  cell: (row: T) => ReactNode;
  /** What to sort by, when that is not the text itself. */
  by?: (row: T) => number | string | null;
  /** A number, lined up on the right. */
  num?: boolean;
  wide?: boolean;
  help?: string;
}

/** Order two cells, with empty ones always last. */
function order(a: unknown, b: unknown, down: boolean): number {
  const none = (x: unknown) => x === null || x === undefined || x === "";
  if (none(a) || none(b)) return Number(none(a)) - Number(none(b));
  return (a! < b! ? -1 : a! > b! ? 1 : 0) * (down ? -1 : 1);
}

/** A table that sorts when a heading is pressed: once, then the other way, then back as it came. */
export function Table<T>({ label, columns, rows }: { label: string; columns: Column<T>[]; rows: readonly T[] }) {
  const [sort, setSort] = useState<{ name: string; down: boolean; flipped: boolean } | null>(null), by = columns.find((c) => c.name === sort?.name);
  const sorted = useMemo(() => {
    const all = rows.map((row, i) => ({ row, i }));
    return by ? all.sort((a, b) => order((by.by ?? by.cell)(a.row), (by.by ?? by.cell)(b.row), sort!.down)) : all;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the columns are made afresh each time but mean the same
  }, [rows, sort]);
  const press = ({ name, num = false }: Column<T>) => setSort((s) => (s?.name !== name ? { name, down: num, flipped: false } : s.flipped ? null : { name, down: !s.down, flipped: true }));
  return (
    <div className="table" tabIndex={0} role="region" aria-label={label}>
      <table>
        <thead><tr>{columns.map((c) => (
          <th key={c.name} className={c.num ? "num" : undefined} aria-sort={c === by ? (sort!.down ? "descending" : "ascending") : undefined}>
            <button type="button" onClick={() => press(c)}>{c.name}</button>{c.help && <Help about={c.name}>{c.help}</Help>}
          </th>))}</tr></thead>
        <tbody>{sorted.map(({ row, i }) => <tr key={i}>{columns.map((c) => <td key={c.name} className={c.num ? "num" : c.wide ? "wide" : undefined}>{c.cell(row)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

// -- choices ------------------------------------------------------------------------------------
export interface Option { value: string; name: string }
export const Select = ({ label, value, options, help, onChange }: { label: string; value: string; options: readonly Option[]; help?: string; onChange: (value: string) => void }) => (
  <div className="field"><label>{label}<select value={value} onChange={(e) => onChange(e.target.value)}>{options.map((o) => <option key={o.value} value={o.value}>{o.name}</option>)}</select></label>{help && <Help about={label}>{help}</Help>}</div>
);

/** Pick any number of names. Each shows as a tag that can be taken off again. */
export function Several({ label, options, chosen, onChange }: { label: string; options: readonly Option[]; chosen: readonly string[]; onChange: (chosen: string[]) => void }) {
  return (
    <div className="field">
      <label>{label}
        <select value="" onChange={(e) => onChange([...chosen, e.target.value])}>
          <option value="" disabled>Choose a player</option>
          {options.filter((o) => !chosen.includes(o.value)).map((o) => <option key={o.value} value={o.value}>{o.name}</option>)}
        </select>
      </label>
      {chosen.length > 0 && <ul className="tags">{options.filter((o) => chosen.includes(o.value)).map((o) => <li key={o.value}>{o.name}<button type="button" aria-label={`Remove ${o.name}`} onClick={() => onChange(chosen.filter((x) => x !== o.value))}>×</button></li>)}</ul>}
    </div>
  );
}
