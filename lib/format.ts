/**
 * Numbers as text, with Python's rounding.
 *
 * Python rounds an exact half to the even digit ("0.5" becomes "0", "2.5" becomes "2"). JavaScript rounds it up.
 * The two versions of this app print the same sentences, so this follows Python.
 */

/** '{:.Nf}'. */
export function fixed(x: number, digits: number): string {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x < 0 ? "-inf" : "inf";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  const a = Math.abs(x);
  const scaled = a * 2 ** (digits + 1);               // a tie is an odd multiple of 1 / 2^(digits + 1)
  if (Number.isInteger(scaled) && scaled % 2 === 1 && a * 10 ** digits < 2 ** 52) {
    let n = Math.floor(a * 10 ** digits);
    if (n % 2 === 1) n++;
    const text = String(n).padStart(digits + 1, "0");
    return sign + (digits ? text.slice(0, -digits) + "." + text.slice(-digits) : text);
  }
  return sign + a.toFixed(digits);
}

/** '{:,.Nf}'. */
export function commas(x: number, digits = 0): string {
  const [whole, part] = fixed(x, digits).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return part === undefined ? grouped : grouped + "." + part;
}

/** '{:+.Nf}'. */
export function signed(x: number, digits: number): string {
  const text = fixed(x, digits);
  return text.startsWith("-") ? text : "+" + text;
}

/** '{:g}': up to six significant digits with no trailing zeros. */
export function general(x: number): string {
  if (!Number.isFinite(x)) return fixed(x, 0);
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const [digits, power] = x.toExponential(5).split("e");
  const exp = Number(power);
  if (exp < -4 || exp >= 6) {
    const mant = digits.includes(".") ? digits.replace(/\.?0+$/, "") : digits;
    return `${mant}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  const text = fixed(x, Math.max(5 - exp, 0));
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/** '{:+g}'. */
export function signedGeneral(x: number): string {
  const text = general(x);
  return text.startsWith("-") ? text : "+" + text;
}

/** Python's round(x, digits). */
export function round(x: number, digits = 0): number {
  return Number.isFinite(x) ? Number(fixed(x, digits)) : x;
}

/** "a", "a and b", "a, b and c". */
export function join(names: readonly string[], word = "and"): string {
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} ${word} ${names[names.length - 1]}`;
}

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
