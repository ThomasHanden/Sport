/**
 * Small numeric helpers.
 *
 * Sums and sorts follow numpy's method, not just its result: adding the same numbers in another order can change the
 * last digit, and numpy leaves tied items in an order of its own. Copying both keeps the two versions in step.
 */

/** numpy's pairwise sum of n values starting at `at`. */
function pairwise(a: ArrayLike<number>, at: number, n: number): number {
  if (n < 8) {
    let out = 0;
    for (let i = at; i < at + n; i++) out += a[i];
    return out;
  }
  if (n <= 128) {
    let r0 = a[at], r1 = a[at + 1], r2 = a[at + 2], r3 = a[at + 3], r4 = a[at + 4], r5 = a[at + 5], r6 = a[at + 6], r7 = a[at + 7];
    const whole = at + n - (n % 8);
    let i = at + 8;
    for (; i < whole; i += 8) {
      r0 += a[i]; r1 += a[i + 1]; r2 += a[i + 2]; r3 += a[i + 3]; r4 += a[i + 4]; r5 += a[i + 5]; r6 += a[i + 6]; r7 += a[i + 7];
    }
    let out = r0 + r1 + (r2 + r3) + (r4 + r5 + (r6 + r7));
    for (; i < at + n; i++) out += a[i];
    return out;
  }
  let half = Math.floor(n / 2);
  half -= half % 8;
  return pairwise(a, at, half) + pairwise(a, at + half, n - half);
}

export function sum(a: ArrayLike<number>, at = 0, n = a.length - at): number {
  let out = 0;
  for (let i = 0; i < n; i += 8192) out += pairwise(a, at + i, Math.min(8192, n - i));
  return out;
}

export const mean = (a: ArrayLike<number>): number => sum(a) / a.length;

/** Variance around the mean. `ddof` 1 gives the sample variance. */
export function variance(a: ArrayLike<number>, ddof = 0): number {
  const m = mean(a), sq = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) sq[i] = (a[i] - m) * (a[i] - m);
  return sum(sq) / (a.length - ddof);
}

/** Sum of a[i] * w[i]. */
export function dot(a: ArrayLike<number>, w: ArrayLike<number>): number {
  const x = new Float64Array(a.length);
  for (let i = 0; i < x.length; i++) x[i] = a[i] * w[i];
  return sum(x);
}

export const average = (a: ArrayLike<number>, w: ArrayLike<number>): number => dot(a, w) / sum(w);

export function median(a: readonly number[]): number {
  const s = [...a].sort((x, y) => x - y), mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Values below which these shares of `a` fall, reading between neighbors from the nearer one. */
export function quantile(a: ArrayLike<number>, shares: readonly number[]): number[] {
  const s = Float64Array.from(a).sort();
  return shares.map((q) => {
    const at = (s.length - 1) * q, i = Math.floor(at), low = s[i], high = s[Math.min(i + 1, s.length - 1)], t = at - i;
    return t < 0.5 ? low + (high - low) * t : high - (high - low) * (1 - t);
  });
}

/** Even steps from 0 to 1, as numpy makes them: its third of ten is 0.30000000000000004, and that last digit can move a value to another bin. */
export const evenly = (parts: number): number[] => Array.from({ length: parts + 1 }, (_, i) => (i === parts ? 1 : i * (1 / parts)));

export const clip = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

/** Nearest whole number, exact halves to the even one. */
export function rint(x: number): number {
  const down = Math.floor(x), gap = x - down;
  return gap < 0.5 ? down : gap > 0.5 ? down + 1 : down % 2 === 0 ? down : down + 1;
}

/** First position in sorted `a` where `x` could go. */
export function searchsorted(a: ArrayLike<number>, x: number, n = a.length): number {
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Straight lines between the points (xs, ys), flat beyond the ends. */
export function interp(x: number, xs: readonly number[], ys: readonly number[]): number {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) {
    if (x < xs[i]) return ((ys[i] - ys[i - 1]) / (xs[i] - xs[i - 1])) * (x - xs[i - 1]) + ys[i - 1];
  }
  return ys[ys.length - 1];
}

/** How much a game of this age counts when its weight halves every `halfLife`. */
export const decay = (age: number, halfLife: number): number => 0.5 ** (Math.max(age, 0) / halfLife);

/** Positions that put `v` in order, with ties left where numpy's default sort leaves them. */
export function sortOrder(v: ArrayLike<number>): Int32Array {
  const s = Int32Array.from({ length: v.length }, (_, i) => i), stack: [number, number][] = [];
  const swap = (i: number, j: number) => { const t = s[i]; s[i] = s[j]; s[j] = t; };
  let lo = 0, hi = v.length - 1;
  for (;;) {
    while (hi - lo > 15) {
      const mid = lo + ((hi - lo) >> 1);
      if (v[s[mid]] < v[s[lo]]) swap(mid, lo);
      if (v[s[hi]] < v[s[mid]]) swap(hi, mid);
      if (v[s[mid]] < v[s[lo]]) swap(mid, lo);
      const pivot = v[s[mid]];
      let i = lo, j = hi - 1;
      swap(mid, j);
      for (;;) {
        do i++; while (v[s[i]] < pivot);
        do j--; while (pivot < v[s[j]]);
        if (i >= j) break;
        swap(i, j);
      }
      swap(i, hi - 1);
      if (i - lo < hi - i) { stack.push([i + 1, hi]); hi = i - 1; }
      else { stack.push([lo, i - 1]); lo = i + 1; }
    }
    for (let a = lo + 1; a <= hi; a++) {
      const x = s[a];
      let b = a;
      while (b > lo && v[x] < v[s[b - 1]]) { s[b] = s[b - 1]; b--; }
      s[b] = x;
    }
    const next = stack.pop();
    if (!next) return s;
    [lo, hi] = next;
  }
}

/** One row of a regression: the columns that are not zero, and their values. */
export interface SparseRow {
  cols: ArrayLike<number>;
  vals: ArrayLike<number>;
}

/** Weighted ridge regression that shrinks toward `prior`. */
export function ridge(X: readonly SparseRow[], y: ArrayLike<number>, w: ArrayLike<number>, penalty: ArrayLike<number>, prior: ArrayLike<number>): Float64Array {
  const n = penalty.length, A = new Float64Array(n * n), b = new Float64Array(n);
  X.forEach(({ cols, vals }, r) => {
    for (let i = 0; i < cols.length; i++) {
      const left = vals[i] * w[r], row = cols[i] * n;
      b[cols[i]] += left * y[r];
      for (let j = 0; j < cols.length; j++) if (cols[j] <= cols[i]) A[row + cols[j]] += left * vals[j];
    }
  });
  for (let i = 0; i < n; i++) {
    A[i * n + i] += penalty[i];
    b[i] += penalty[i] * prior[i];
  }
  // Cholesky: A is symmetric with a positive penalty on every column, so A = L·Lᵀ. L replaces A in place.
  for (let i = 0; i < n; i++) {
    const ri = i * n;
    for (let j = 0; j <= i; j++) {
      const rj = j * n;
      let s = A[ri + j];
      for (let k = 0; k < j; k++) s -= A[ri + k] * A[rj + k];
      A[ri + j] = i === j ? Math.sqrt(s) : s / A[rj + j];
    }
  }
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= A[i * n + k] * b[k];
    b[i] = s / A[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let k = i + 1; k < n; k++) s -= A[k * n + i] * b[k];
    b[i] = s / A[i * n + i];
  }
  if (!b.every(Number.isFinite)) throw new Error("Ratings did not solve");
  return b;
}

/** Split rows into groups, keeping their order. */
export function groupBy<T, K>(rows: Iterable<T>, key: (row: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const row of rows) {
    const k = key(row), got = out.get(k);
    if (got) got.push(row);
    else out.set(k, [row]);
  }
  return out;
}
