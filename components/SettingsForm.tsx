"use client";
/** The settings. They stay in this browser and go along with each request. */
import { useState } from "react";
import { fixed, round } from "@/lib/format";
import { makeSettings, POLYMARKET_US_TIERS, POLYMARKET_VENUES, RANGES, type Settings } from "@/lib/settings";
import { Expander, Help, Select } from "./ui";

const named = (names: readonly string[]) => names.map((name) => ({ value: name, name }));
/** The named choice closest to a number. */
const closest = (options: Record<string, number>, x: number): string => Object.keys(options).reduce((a, b) => (Math.abs(options[b] - x) < Math.abs(options[a] - x) ? b : a));

/** What the form holds while it is being edited. Numbers stay as typed. */
const draftOf = (s: Settings) => ({
  ...s, quantity: String(s.quantity), edge: String(round(100 * s.min_edge, 2)), range: closest(RANGES, s.range_z), tier: closest(POLYMARKET_US_TIERS, s.polymarket_us_theta), gap: fixed(100 * s.market_gap_flag, 0), back: String(s.parlay_lookback_minutes),
});

export function SettingsForm({ settings, onSave }: { settings: Settings; onSave: (settings: Settings) => void }) {
  const [draft, setDraft] = useState(() => draftOf(settings)), set = (change: Partial<typeof draft>) => setDraft({ ...draft, ...change });
  const save = () => onSave(makeSettings({
    ...settings, quantity: Number(draft.quantity), min_edge: Number(draft.edge) / 100, range_z: RANGES[draft.range], polymarket_venue: draft.polymarket_venue, use_kalshi: draft.use_kalshi, benchmark_guard: draft.benchmark_guard,
    require_support: draft.require_support, search_parlays: draft.search_parlays, polymarket_us_theta: POLYMARKET_US_TIERS[draft.tier], kalshi_member: draft.kalshi_member, market_gap_flag: Number(draft.gap) / 100, parlay_lookback_minutes: Number(draft.back),
  }));
  const amount = (label: string, key: "quantity" | "edge" | "gap" | "back", min: number, max: number, step: number, help?: string) => (
    <div className="field"><label>{label}<input type="number" required min={min} max={max} step={step} value={draft[key]} onChange={(e) => set({ [key]: e.target.value })} /></label>{help && <Help about={label}>{help}</Help>}</div>
  );
  const tick = (label: string, key: "use_kalshi" | "benchmark_guard" | "require_support" | "search_parlays", help?: string) => (
    <div className="field"><label className="check"><input type="checkbox" checked={draft[key]} onChange={(e) => set({ [key]: e.target.checked })} />{label}</label>{help && <Help about={label}>{help}</Help>}</div>
  );
  return (
    <>
      <h2>Settings</h2>
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        {amount("Contracts per bet", "quantity", 1, 100_000, 1, "Prices are the average cost of buying this many, with fees.")}
        {amount("Minimum edge (¢ per contract)", "edge", 0, 50, 0.1, "The low end of the model's range must beat the full cost by at least this much.")}
        <Select label="Probability range" value={draft.range} options={named(Object.keys(RANGES))} onChange={(range) => set({ range })} help="Wider is stricter. Picks are ranked on the low end." />
        <Select label="Polymarket venue" value={draft.polymarket_venue} options={Object.entries(POLYMARKET_VENUES).map(([value, name]) => ({ value, name }))} onChange={(polymarket_venue) => set({ polymarket_venue })} />
        {tick("Use Kalshi", "use_kalshi")}
        {tick("Sportsbook line must agree", "benchmark_guard", "When sportsbook odds are available, the low end can be no higher than their no-margin chance.")}
        {tick("Need support besides the model", "require_support", "On: a bet is a Buy only if sportsbook odds also clear the price, or past picks on that market beat real exchange prices. Everything else is a model lead. Off: the model's range alone decides.")}
        {tick("Look for parlays", "search_parlays")}
        <Expander title="Fees and model" lazy={false}>
          <Select label="Polymarket US fee tier" value={draft.tier} options={named(Object.keys(POLYMARKET_US_TIERS))} onChange={(tier) => set({ tier })} />
          <Select label="Kalshi account" value={draft.kalshi_member} options={[{ value: "direct", name: "Opened on Kalshi" }, { value: "broker", name: "Through a broker or partner app" }]} onChange={(kalshi_member) => set({ kalshi_member })} help="Changes how fees are rounded." />
          {amount("Flag picks this far from the market (points)", "gap", 1, 100, 1)}
          {amount("Search combos listed in the last (minutes)", "back", 5, 240, 5)}
        </Expander>
        <button className="button">Save settings</button>
      </form>
      <p className="quiet">Read-only. This app has no login and cannot place a bet. Forecasts are estimates and can be wrong. Help with gambling problems: 1-800-GAMBLER.</p>
    </>
  );
}
