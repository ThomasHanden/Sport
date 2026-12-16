/** Time helpers. Times are milliseconds since 1970, in UTC, and shown in US Eastern time. */
import { fixed } from "./format";

export type Time = number;
export const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** The clock. Replaced only by the tests and by the comparison with the Python version. */
export const clock = { now: (): Time => Date.now() };
export const now = (): Time => clock.now();

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}:?\d{2}(?::\d{2})?)?)?$/;

/** Read an ISO timestamp. A time with no zone is taken as UTC. Null if it is unusable. */
export function parseIso(value: unknown): Time | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined) return null;
  const m = ISO.exec(String(value).trim());
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac = "", zone = "Z"] = m;
  const day = Date.UTC(+y, +mo - 1, +d);
  const back = new Date(day);
  if (back.getUTCMonth() !== +mo - 1 || back.getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59) return null;
  let shift = 0;
  if (zone !== "Z") {
    const digits = zone.slice(1).replace(/:/g, "");
    shift = (zone[0] === "-" ? -1 : 1) * (+digits.slice(0, 2) * HOUR + +digits.slice(2, 4) * MINUTE);
  }
  return day + +h * HOUR + +mi * MINUTE + +s * SECOND + Math.floor(+`0.${frac || 0}` * 1000) - shift;
}

/** '2026-12-14T19:55:31Z'. */
export function iso(t: Time): string;
export function iso(t: Time | null | undefined): string | null;
export function iso(t: Time | null | undefined): string | null {
  return t === null || t === undefined ? null : new Date(t).toISOString().slice(0, 19) + "Z";
}

// -- Eastern time -------------------------------------------------------------------------------
const NY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
});
const offsets = new Map<number, number>();

/** How far Eastern time is from UTC at a moment. The zone only changes on the hour, so one lookup per hour is enough. */
function offset(t: Time): number {
  const hour = Math.floor(t / HOUR);
  let out = offsets.get(hour);
  if (out === undefined) {
    const p: Record<string, number> = {};
    for (const x of NY.formatToParts(hour * HOUR)) if (x.type !== "literal") p[x.type] = Number(x.value);
    out = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - hour * HOUR;
    offsets.set(hour, out);
  }
  return out;
}

/** A moment as Eastern wall-clock time, carried in a Date's UTC fields. */
export const eastern = (t: Time): Date => new Date(t + offset(t));

/** The moment an Eastern wall-clock time happened. A time skipped in spring moves forward, as clocks do. */
export function fromEastern(year: number, month: number, day: number, hour = 0, minute = 0): Time {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const guess = wall - offset(wall + 5 * HOUR);
  const t = wall - offset(guess);
  return t + offset(t) === wall ? t : Math.max(t, guess);
}

/** A calendar day, as 'YYYY-MM-DD'. These sort and compare as text. */
export type Day = string;
export const dayOf = (t: Time): Day => eastern(t).toISOString().slice(0, 10);
export const dayNumber = (d: Day): number => Date.parse(d + "T00:00:00Z") / DAY;
export const daysBetween = (a: Day, b: Day): number => dayNumber(b) - dayNumber(a);
export const addDays = (d: Day, n: number): Day => new Date((dayNumber(d) + n) * DAY).toISOString().slice(0, 10);
/** Monday is 0, as in Python. */
export const weekday = (d: Day): number => (new Date(dayNumber(d) * DAY).getUTCDay() + 6) % 7;
/** Midnight Eastern at the start of a day. */
export const startOfDay = (d: Day): Time => fromEastern(+d.slice(0, 4), +d.slice(5, 7), +d.slice(8, 10));
export const makeDay = (y: number, m: number, d: number): Day | null => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
};

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** 'Mon Dec 14, 8:15 PM ET' */
export function fmtEt(t: Time | null | undefined, opts: { date?: boolean; seconds?: boolean } = {}): string {
  if (t === null || t === undefined) return "time unknown";
  const d = eastern(t), two = (n: number) => String(n).padStart(2, "0");
  const time = `${d.getUTCHours() % 12 || 12}:${two(d.getUTCMinutes())}${opts.seconds ? ":" + two(d.getUTCSeconds()) : ""} ${d.getUTCHours() < 12 ? "AM" : "PM"} ET`;
  return opts.date === false ? time : `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${time}`;
}

/** 'Dec 14' */
export function shortDay(d: Day): string {
  return `${MONTHS[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}`;
}
/** 'Dec 14, 2026', for the Eastern day a moment falls on. */
export const longDay = (t: Time): string => `${shortDay(dayOf(t))}, ${eastern(t).getUTCFullYear()}`;

export function ageText(t: Time | null | undefined, at: Time = now()): string {
  if (t === null || t === undefined) return "unknown age";
  const secs = Math.trunc((at - t) / 1000);
  if (secs < 0) return "just now";
  if (secs < 90) return `${secs}s ago`;
  if (secs < 5400) return `${fixed(secs / 60, 0)} min ago`;
  if (secs < 172800) return `${fixed(secs / 3600, 0)} h ago`;
  return `${fixed(secs / 86400, 0)} days ago`;
}
