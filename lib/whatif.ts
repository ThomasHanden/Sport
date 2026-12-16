/** Play a game again with a doubtful player certain to play, then certain to miss it, and see which bets change. */
import type { Bet } from "./contracts";
import { values } from "./explain";
import type { Calibration } from "./models/common";
import { mean } from "./numeric";
import { openListing } from "./pack";
import type { Doubt, ListingData, Outcome, Replay, Scenario } from "./results";
import type { Settings } from "./settings";
import { Forecaster, priceListing, simulate } from "./value";

/** A bet on show: its forecast with everybody's status left open, and the price it would be bought at. */
export interface Row {
  bet: Bet;
  p: number;
  modelLow: number;
  listing: ListingData;
  live: boolean;
}

const clears = (x: Outcome): boolean => x.label === "Buy" || x.label === "Too thin";

/** The scenarios worth showing under each row. */
export function whatIf({ context, benchmarks }: Replay, { id, name, team, play, status }: Doubt, rows: readonly Row[], settings: Settings, calib: Calibration): (Scenario | null)[] {
  const run = (plays: boolean): (Outcome | null)[] => {
    const sim = simulate(context, settings, calib, { [id]: plays }), forecaster = new Forecaster(sim, calib, settings, benchmarks);
    return rows.map((row) => {
      const { prop } = row.bet;
      if (prop.kind === "player" && prop.subject === id) return null;
      if (sim.supports(prop) || sim.mask(prop).reduce((a, b) => a + b, 0) < 5) return null;
      const view = forecaster.view(row.bet), guard = view.low < view.modelLow ? view.low : 1;
      // Keep the width of the main range, so a label only changes when the forecast itself moves.
      view.low = Math.max(Math.min(view.p - (row.p - row.modelLow), guard), 0);
      const { evaluation } = priceListing(view, openListing(row.listing, row.bet), settings, row.live);
      return { p: view.p, low: view.low, label: evaluation.label, mean: mean(values(sim, prop)) };
    });
  };
  const active = run(true), out = run(false);
  return rows.map((_, i) => {
    const a = active[i], b = out[i];
    if (!a || !b) return null;
    const moved = Math.abs(a.p - b.p), changes = clears(a) !== clears(b) && moved >= 0.015;
    return changes || moved >= 0.03 ? { name, team, play, status, active: a, out: b, changes } : null;
  });
}
