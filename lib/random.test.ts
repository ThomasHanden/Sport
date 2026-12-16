/** The same random numbers as numpy, from the same seeds. Samples come from scripts/compare/numpy_samples.py. */
import { describe, expect, it } from "vitest";
import { mean, quantile, sortOrder, sum, variance } from "./numeric";
import { Rng } from "./random";
import samples from "./testing/numpy.json";

const times = <T>(n: number, draw: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => draw(i));
/** Equal, or within a few units in the last place: the two languages compute logarithms slightly differently. */
const near = (got: number[], want: number[]) => got.forEach((x, i) => expect(Math.abs(x - want[i])).toBeLessThanOrEqual(1e-13 * Math.max(1, Math.abs(want[i]))));

describe.each(Object.entries(samples.seeds))("seed %s", (seed, want) => {
  it("draws what numpy draws, in one long run", () => {
    const r = new Rng(Number(seed));
    expect(times(5, () => r.random())).toEqual(want.random);
    expect(times(2000, () => r.normal(3, 2)).slice(-5)).toEqual(want.normal);
    near(times(2000, () => r.exponential()).slice(-5), want.exponential);
    near([0.3, 1, 1.7, 40].map((k) => times(200, () => r.gamma(k)).at(-1)!), want.gamma);
    near([[2.5, 7], [0.6, 8.4]].map(([a, b]) => times(200, () => r.beta(a, b)).at(-1)!), want.beta);
    expect([[10, 0.3], [10, 0.9], [300, 0.4], [5000, 0.02], [200, 0.75]].map(([n, p]) => times(200, () => r.binomial(n, p)).at(-1)!)).toEqual(want.binomial);
    expect(times(40, () => r.category([0.2, 0.5, 0.1, 0.2]))).toEqual(want.category);
    expect([...r.choice([1, 2, 3, 4], 40, [0.1, 0.2, 0.3, 0.4])]).toEqual(want.choice);
    const rows = Int32Array.from({ length: 27 }, (_, i) => i % 9);
    for (let row = 0; row < 3; row++) r.shuffle(rows, 9 * row, 9);
    expect([...rows]).toEqual(want.permuted.flat());
    expect(times(2, () => r.random())).toEqual(want.after);                      // nothing above used a draw too many or too few
  });
});

it("adds, averages and sorts the way numpy does", () => {
  const want = samples.arithmetic, r = new Rng(1), x = times(20000, () => r.normal(0, 1e3) ** 3);
  near([sum(x), mean(x), variance(x, 1), ...quantile(x, [0, 0.1, 0.5, 0.9, 1])], [want.sum, want.mean, want.variance, ...want.quantile]);
  expect([...sortOrder(want.ties)]).toEqual(want.order);
});

it.each([-1, 0.5, 4294967296, NaN])("refuses %s as a seed", (seed) => expect(() => new Rng(seed)).toThrow(RangeError));
