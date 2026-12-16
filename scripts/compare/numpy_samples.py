"""Write down numbers that numpy makes, for lib/random.test.ts to check the TypeScript copy of its generator against.

  .venv/bin/python scripts/compare/numpy_samples.py

The forecasts of the two versions agree only while both draw the same random numbers in the same order.
"""
import json
from pathlib import Path

import numpy as np

OUT = Path(__file__).resolve().parent.parent.parent / "lib" / "testing" / "numpy.json"


def samples(seed: int) -> dict:
    """One long run from one seed, so every draw also depends on all the draws before it."""
    r = np.random.default_rng(seed)
    out = dict(random=r.random(5), normal=r.normal(3, 2, 2000)[-5:], exponential=r.exponential(size=2000)[-5:])
    out["gamma"] = [r.gamma(k, size=200)[-1] for k in (0.3, 1.0, 1.7, 40.0)]
    out["beta"] = [r.beta(a, b, 200)[-1] for a, b in ((2.5, 7.0), (0.6, 8.4))]
    out["binomial"] = [int(r.binomial(n, p, 200)[-1]) for n, p in ((10, 0.3), (10, 0.9), (300, 0.4), (5000, 0.02), (200, 0.75))]
    out["category"] = [int(r.multinomial(1, [0.2, 0.5, 0.1, 0.2]).argmax()) for _ in range(40)]
    out["choice"] = r.choice([1, 2, 3, 4], 40, p=[0.1, 0.2, 0.3, 0.4])
    out["permuted"] = r.permuted(np.tile(np.arange(9), (3, 1)), axis=1)
    out["after"] = r.random(2)
    return {k: np.asarray(v).tolist() for k, v in out.items()}


def arithmetic() -> dict:
    """Sums, shares and ties, where the method used changes the last digits or the order."""
    x = np.random.default_rng(1).normal(0, 1e3, 20000) ** 3
    ties = np.random.default_rng(2).integers(0, 12, 500)
    return dict(sum=x.sum(), mean=x.mean(), variance=x.var(ddof=1), quantile=np.quantile(x, [0, 0.1, 0.5, 0.9, 1]).tolist(), ties=ties.tolist(), order=np.argsort(ties).tolist())


if __name__ == "__main__":
    OUT.write_text(json.dumps({"numpy": np.__version__, "seeds": {str(s): samples(s) for s in (0, 7, 20260901, 4294967295)}, "arithmetic": arithmetic()}) + "\n")
    print("Wrote", OUT)
