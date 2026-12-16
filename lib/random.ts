/**
 * numpy's random numbers in TypeScript.
 *
 * The forecasts are averages over simulated games, so the two versions of this app can only be compared number for
 * number if they simulate the same games. This reproduces numpy 2.0.2's `default_rng(seed)`: the PCG64 generator and
 * the draws the models use, in the same order. The algorithms are numpy's (distributions.c, BSD 3-Clause).
 */
import { FE, FI, KE, KI, WE, WI } from "./ziggurat";

const NOR_R = 3.6541528853610087963519472518;
const NOR_INV = 0.27366123732975827203338247596;
const EXP_R = 7.6971174701310497140446280481;

// PCG64's 128-bit multiplier as four 32-bit pieces, lowest first.
const M0 = 0x9fccf645, M1 = 0x4385df64, M2 = 0x1fc65da4, M3 = 0x2360ed05;
const TWO32 = 4294967296, INV32 = 1 / 4294967296, INV53 = 1 / 9007199254740992;
const BLOCK = 4096;
const imul = Math.imul;

/** numpy's SeedSequence for one whole-number seed below 2^32. */
function seedWords(seed: number): number[] {
  let hash = 0x43b0d7e5;
  const pool = [0, 0, 0, 0];
  const entropy = [seed >>> 0];
  const hashmix = (v: number) => {
    v = (v ^ hash) >>> 0;
    hash = imul(hash, 0x931e8875) >>> 0;
    v = imul(v, hash) >>> 0;
    return (v ^ (v >>> 16)) >>> 0;
  };
  const mix = (x: number, y: number) => {
    const r = (imul(0xca01f9dd, x) - imul(0x4973f715, y)) >>> 0;
    return (r ^ (r >>> 16)) >>> 0;
  };
  for (let i = 0; i < 4; i++) pool[i] = hashmix(i < entropy.length ? entropy[i] : 0);
  for (let s = 0; s < 4; s++) for (let d = 0; d < 4; d++) if (s !== d) pool[d] = mix(pool[d], hashmix(pool[s]));
  let next = 0x8b51f9dd;
  const out: number[] = [];
  for (let i = 0; i < 8; i++) {
    let v = (pool[i % 4] ^ next) >>> 0;
    next = imul(next, 0x58f38ded) >>> 0;
    v = imul(v, next) >>> 0;
    out.push((v ^ (v >>> 16)) >>> 0);
  }
  return out;
}

export class Rng {
  private s0 = 0; private s1 = 0; private s2 = 0; private s3 = 0;
  private i0 = 0; private i1 = 0; private i2 = 0; private i3 = 0;
  private readonly hi = new Uint32Array(BLOCK);
  private readonly lo = new Uint32Array(BLOCK);
  private pos = BLOCK;
  private spare = -1;                                  // the unused half of a 64-bit number, kept for the next 32-bit draw

  constructor(seed: number) {
    if (!Number.isInteger(seed) || seed < 0 || seed >= TWO32) throw new RangeError("The seed must be a whole number from 0 to 4294967295");
    const w = seedWords(seed).map(BigInt);
    const u64 = (k: number) => (w[2 * k + 1] << 32n) | w[2 * k];
    const mask = (1n << 128n) - 1n;
    const multiplier = (BigInt(M3) << 96n) | (BigInt(M2) << 64n) | (BigInt(M1) << 32n) | BigInt(M0);
    const start = (u64(0) << 64n) | u64(1);
    const inc = ((((u64(2) << 64n) | u64(3)) << 1n) | 1n) & mask;
    const state = (((inc + start) & mask) * multiplier + inc) & mask;
    const part = (x: bigint, i: number) => Number((x >> BigInt(32 * i)) & 0xffffffffn);
    this.s0 = part(state, 0); this.s1 = part(state, 1); this.s2 = part(state, 2); this.s3 = part(state, 3);
    this.i0 = part(inc, 0); this.i1 = part(inc, 1); this.i2 = part(inc, 2); this.i3 = part(inc, 3);
  }

  /** Make the next block of 64-bit numbers. Working in blocks keeps the 128-bit arithmetic out of every draw. */
  private refill(): void {
    const { hi, lo, i0, i1, i2, i3 } = this;
    let a = this.s0, b = this.s1, c = this.s2, d = this.s3;
    for (let k = 0; k < BLOCK; k++) {
      // state = state * multiplier + increment, modulo 2^128. h is the high half of each 32 x 32 bit product.
      const l00 = imul(a, M0) >>> 0, h00 = ((a * M0 - l00) * INV32 + 0.5) >>> 0;
      const l01 = imul(a, M1) >>> 0, h01 = ((a * M1 - l01) * INV32 + 0.5) >>> 0;
      const l10 = imul(b, M0) >>> 0, h10 = ((b * M0 - l10) * INV32 + 0.5) >>> 0;
      const l02 = imul(a, M2) >>> 0, h02 = ((a * M2 - l02) * INV32 + 0.5) >>> 0;
      const l11 = imul(b, M1) >>> 0, h11 = ((b * M1 - l11) * INV32 + 0.5) >>> 0;
      const l20 = imul(c, M0) >>> 0, h20 = ((c * M0 - l20) * INV32 + 0.5) >>> 0;
      const t0 = l00 + i0, n0 = t0 >>> 0;
      const t1 = h00 + l01 + l10 + i1 + (t0 - n0) * INV32, n1 = t1 >>> 0;
      const t2 = h01 + h10 + l02 + l11 + l20 + i2 + (t1 - n1) * INV32, n2 = t2 >>> 0;
      const n3 = (h02 + h11 + h20 + (imul(a, M3) >>> 0) + (imul(b, M2) >>> 0) + (imul(c, M1) >>> 0) + (imul(d, M0) >>> 0) + i3 + (t2 - n2) * INV32) >>> 0;
      a = n0; b = n1; c = n2; d = n3;
      // Output: the two halves xored, then rotated right by the top six bits.
      const h = d ^ b, l = c ^ a, rot = d >>> 26, q = rot & 31;
      const x = rot & 32 ? l : h, y = rot & 32 ? h : l;
      if (q === 0) { hi[k] = x; lo[k] = y; }
      else { lo[k] = (y >>> q) | (x << (32 - q)); hi[k] = (x >>> q) | (y << (32 - q)); }
    }
    this.s0 = a; this.s1 = b; this.s2 = c; this.s3 = d;
    this.pos = 0;
  }

  /** A number from 0 up to but not including 1. */
  random(): number {
    if (this.pos === BLOCK) this.refill();
    const k = this.pos++;
    return (this.hi[k] * 2097152 + (this.lo[k] >>> 11)) * INV53;
  }

  /** Standard normal. */
  gauss(): number {
    for (;;) {
      if (this.pos === BLOCK) this.refill();
      const k = this.pos++, lo = this.lo[k], idx = lo & 255;
      const rabs = (this.hi[k] & 0x1fffffff) * 8388608 + (lo >>> 9);
      const x = lo & 256 ? -(rabs * WI[idx]) : rabs * WI[idx];
      if (rabs < KI[idx]) return x;                    // 99% of the time
      if (idx === 0) {
        for (;;) {
          const xx = -NOR_INV * Math.log1p(-this.random()), yy = -Math.log1p(-this.random());
          if (yy + yy > xx * xx) return Math.floor(rabs / 256) & 1 ? -(NOR_R + xx) : NOR_R + xx;
        }
      }
      if ((FI[idx - 1] - FI[idx]) * this.random() + FI[idx] < Math.exp(-0.5 * x * x)) return x;
    }
  }

  normal(mean: number, sd: number): number {
    return mean + sd * this.gauss();
  }

  exponential(): number {
    for (;;) {
      if (this.pos === BLOCK) this.refill();
      const k = this.pos++, lo = this.lo[k], idx = (lo >>> 3) & 255;
      const ri = this.hi[k] * 2097152 + (lo >>> 11), x = ri * WE[idx];
      if (ri < KE[idx]) return x;
      if (idx === 0) return EXP_R - Math.log1p(-this.random());
      if ((FE[idx - 1] - FE[idx]) * this.random() + FE[idx] < Math.exp(-x)) return x;
    }
  }

  /** Gamma with scale 1. */
  gamma(shape: number): number {
    if (shape === 1) return this.exponential();
    if (shape === 0) return 0;
    if (shape < 1) {
      for (;;) {
        const u = this.random(), v = this.exponential();
        if (u <= 1 - shape) {
          const x = Math.pow(u, 1 / shape);
          if (x <= v) return x;
        } else {
          const y = -Math.log((1 - u) / shape), x = Math.pow(1 - shape + shape * y, 1 / shape);
          if (x <= v + y) return x;
        }
      }
    }
    const b = shape - 1 / 3, c = 1 / Math.sqrt(9 * b);
    for (;;) {
      let x: number, v: number;
      do { x = this.gauss(); v = 1 + c * x; } while (v <= 0);
      v = v * v * v;
      const u = this.random();
      if (u < 1 - 0.0331 * (x * x) * (x * x)) return b * v;
      if (Math.log(u) < 0.5 * x * x + b * (1 - v + Math.log(v))) return b * v;
    }
  }

  beta(a: number, b: number): number {
    if (a <= 1 && b <= 1) throw new RangeError("Not needed here: numpy uses another method when both shapes are 1 or less");
    const x = this.gamma(a), y = this.gamma(b);
    return x / (x + y);
  }

  binomial(n: number, p: number): number {
    if (n === 0 || p === 0) return 0;
    if (p <= 0.5) return p * n <= 30 ? this.inversion(n, p) : this.rejection(n, p);
    const q = 1 - p;
    return n - (q * n <= 30 ? this.inversion(n, q) : this.rejection(n, q));
  }

  private inversion(n: number, p: number): number {
    const q = 1 - p, qn = Math.exp(n * Math.log(q)), np = n * p;
    const bound = Math.trunc(Math.min(n, np + 10 * Math.sqrt(np * q + 1)));
    let x = 0, px = qn, u = this.random();
    while (u > px) {
      x++;
      if (x > bound) { x = 0; px = qn; u = this.random(); }
      else { u -= px; px = ((n - x + 1) * p * px) / (x * q); }
    }
    return x;
  }

  /** Kachitvichyanukul and Schmeiser's BTPE, for larger counts. */
  private rejection(n: number, p: number): number {
    const q = 1 - p, fm = n * p + p, m = Math.floor(fm);
    const p1 = Math.floor(2.195 * Math.sqrt(n * p * q) - 4.6 * q) + 0.5;
    const xm = m + 0.5, xl = xm - p1, xr = xm + p1, c = 0.134 + 20.5 / (15.3 + m);
    let a = (fm - xl) / (fm - xl * p);
    const laml = a * (1 + a / 2);
    a = (xr - fm) / (xr * q);
    const lamr = a * (1 + a / 2);
    const p2 = p1 * (1 + 2 * c), p3 = p2 + c / laml, p4 = p3 + c / lamr, nrq = n * p * q;
    for (;;) {
      const u = this.random() * p4;
      let v = this.random(), y: number;
      if (u <= p1) return Math.floor(xm - p1 * v + u);
      if (u <= p2) {
        const x = xl + (u - p1) / c;
        v = v * c + 1 - Math.abs(m - x + 0.5) / p1;
        if (v > 1) continue;
        y = Math.floor(x);
      } else if (u <= p3) {
        y = Math.floor(xl + Math.log(v) / laml);
        if (y < 0 || v === 0) continue;
        v = v * (u - p2) * laml;
      } else {
        y = Math.floor(xr - Math.log(v) / lamr);
        if (y > n || v === 0) continue;
        v = v * (u - p3) * lamr;
      }
      const k = Math.abs(y - m);
      if (!(k > 20 && k < nrq / 2 - 1)) {
        const s = p / q, step = s * (n + 1);
        let f = 1;
        if (m < y) for (let i = m + 1; i <= y; i++) f *= step / i - s;
        else for (let i = y + 1; i <= m; i++) f /= step / i - s;
        if (v > f) continue;
        return y;
      }
      const rho = (k / nrq) * ((k * (k / 3 + 0.625) + 0.16666666666666666) / nrq + 0.5), t = (-k * k) / (2 * nrq), la = Math.log(v);
      if (la < t - rho) return y;
      if (la > t + rho) continue;
      const x1 = y + 1, f1 = m + 1, z = n + 1 - m, w = n - y + 1;
      const tail = (d: number) => (13680 - (462 - (132 - (99 - 140 / (d * d)) / (d * d)) / (d * d)) / (d * d)) / d / 166320;
      if (la > xm * Math.log(f1 / x1) + (n - m + 0.5) * Math.log(z / w) + (y - m) * Math.log((w * p) / (x1 * q)) + tail(f1) + tail(z) + tail(x1) + tail(w)) continue;
      return y;
    }
  }

  /** Which of several outcomes one trial lands on: numpy's multinomial(1, p). */
  category(p: readonly number[]): number {
    let left = 1;
    const last = p.length - 1;
    for (let j = 0; j < last; j++) {
      if (this.binomial(1, p[j] / left)) return j;
      left -= p[j];
    }
    return last;
  }

  /** numpy's choice(values, size, p): all draws at once, weighted. */
  choice(values: readonly number[], size: number, p: readonly number[]): Float64Array {
    const cdf: number[] = [];
    let sum = 0;
    for (const x of p) cdf.push((sum += x));
    const top = cdf[cdf.length - 1];
    for (let i = 0; i < cdf.length; i++) cdf[i] /= top;
    const out = new Float64Array(size);
    for (let i = 0; i < size; i++) {
      const u = this.random();
      let k = 0;
      while (k < cdf.length && cdf[k] <= u) k++;
      out[i] = values[k];
    }
    return out;
  }

  private bits32(): number {
    if (this.spare >= 0) {
      const v = this.spare;
      this.spare = -1;
      return v;
    }
    if (this.pos === BLOCK) this.refill();
    const k = this.pos++;
    this.spare = this.hi[k];
    return this.lo[k];
  }

  /** Shuffle a[from .. from+n) in place: one row of numpy's permuted(axis=1). */
  shuffle(a: Int32Array | Float64Array, from: number, n: number): void {
    for (let i = n - 1; i > 0; i--) {
      let mask = i;
      mask |= mask >>> 1; mask |= mask >>> 2; mask |= mask >>> 4; mask |= mask >>> 8; mask |= mask >>> 16;
      let j: number;
      do { j = (this.bits32() & mask) >>> 0; } while (j > i);
      const t = a[from + i];
      a[from + i] = a[from + j];
      a[from + j] = t;
    }
  }
}
