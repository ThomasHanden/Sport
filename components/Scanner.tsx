"use client";
/** The scan screen: paste matchups, settle which game is meant, then watch the results come in. */
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { choose, newScan, oldestPrice, reasonOf, refreshPrices, runScan, type Lineup, type Scan } from "@/lib/flow";
import type { CalibrationRecord } from "@/lib/models/common";
import type { Settings } from "@/lib/settings";
import type { Call, Output } from "@/lib/steps";
import { fmtEt, now, SECOND } from "@/lib/time";
import { ask } from "./api";
import { Results } from "./Results";
import { keep, useSaved } from "./saved";
import { Help, Notice, Spinner } from "./ui";

/** Prices older than this are read again when you come back to them. A refresh that didn't help isn't repeated at once. */
const TOO_OLD = 90 * SECOND, TRY_AGAIN = 30 * SECOND;

type Found = Output<"resolve">;
/** What the screen is doing. The settings it was started with are kept, because changing them makes it out of date. */
type View = { settings: Settings } & ({ now: "finding" } | { now: "asking"; found: Found } | { now: "scanning"; scan: Scan } | { now: "stuck"; why: string });

export function Scanner({ settings, past }: { settings: Settings; past: CalibrationRecord }) {
  const saved = useSaved("matchups"), [typed, setTyped] = useState<string | null>(null), [last, setLast] = useState<View | null>(null), view = last?.settings === settings ? last : null;
  // Each scan gets a number. Whatever an older one still sends back is ignored.
  const turn = useRef(0), [refreshing, setRefreshing] = useState(false), [trouble, setTrouble] = useState(""), tried = useRef(0);
  useEffect(() => () => { turn.current++; }, [settings]);

  async function find(text: string): Promise<void> {
    const mine = ++turn.current, show = (view: View) => { if (mine === turn.current) setLast(view); };
    keep("matchups", text);
    if (!text.trim()) return show({ settings, now: "stuck", why: "Enter at least one matchup, like 'Steelers at Jaguars'." });
    show({ settings, now: "finding" });
    try {
      const found = await ask("resolve", { text, settings });
      if (mine !== turn.current) return;
      if (found.lines.some((r) => r.status === "choose")) show({ settings, now: "asking", found });
      else await scan(found);
    } catch (err) { show({ settings, now: "stuck", why: `The games could not be looked up. ${reasonOf(err)}.` }); }
  }

  async function scan({ lines, status }: Found, lineup: Lineup = {}): Promise<void> {
    const mine = ++turn.current, current = () => mine === turn.current;
    const call = ((name, body) => (current() ? ask(name, body) : Promise.reject(new Error("Replaced by a newer scan")))) as Call;
    setTrouble("");
    await runScan(call, newScan(lines, status, settings, lineup), (scan) => { if (current()) setLast({ settings, now: "scanning", scan }); });
  }

  async function refresh(scan: Scan): Promise<void> {
    const mine = turn.current;
    tried.current = now();
    setRefreshing(true);
    try {
      const fresh = await refreshPrices(ask, scan);
      if (mine === turn.current) { setLast({ settings: scan.settings, now: "scanning", scan: fresh }); setTrouble(""); }
    } catch (err) { if (mine === turn.current) setTrouble(reasonOf(err)); }
    setRefreshing(false);
  }

  // Coming back to the page, or touching it, never leaves an old price standing.
  const check = useEffectEvent(() => {
    if (view?.now !== "scanning" || !view.scan.done || refreshing || document.hidden || now() - tried.current < TRY_AGAIN) return;
    const oldest = oldestPrice(view.scan);
    if (oldest !== null && now() - oldest > TOO_OLD) void refresh(view.scan);
  });
  useEffect(() => {
    const on = ["visibilitychange", "pointerdown", "keydown"];
    for (const name of on) document.addEventListener(name, check);
    return () => { for (const name of on) document.removeEventListener(name, check); };
  }, []);

  return (
    <>
      <form onSubmit={(e) => { e.preventDefault(); void find(typed ?? saved ?? ""); }}>
        <div className="field">
          <label htmlFor="matchups">Matchups</label><Help about="Matchups">One per line, like 'Commanders at Eagles' or 'Knicks at Celtics Jan 13'. NFL and NBA.</Help>
          <textarea id="matchups" rows={5} maxLength={20_000} spellCheck={false} placeholder={"Steelers at Jaguars\nWizards at Celtics"} value={typed ?? saved ?? ""} onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form!.requestSubmit(); }} />
        </div>
        <button className="button primary">Scan</button>
      </form>
      {view?.now === "finding" && <p className="quiet" role="status"><Spinner />Finding the games</p>}
      {view?.now === "stuck" && <Notice icon="info">{view.why}</Notice>}
      {view?.now === "asking" && <WhichGame found={view.found} onChosen={(lines) => void scan({ ...view.found, lines })} />}
      {view?.now === "scanning" && <Results scan={view.scan} past={past} trouble={trouble} refreshing={refreshing} onRefresh={() => void refresh(view.scan)} onLineup={(lineup) => void scan({ lines: view.scan.lines, status: [] }, lineup)} />}
    </>
  );
}

/** Asks which game is meant, wherever a line fits more than one. */
export function WhichGame({ found: { lines }, onChosen }: { found: Found; onChosen: (lines: Found["lines"]) => void }) {
  const [picks, setPicks] = useState<Record<number, number>>({});
  return (
    <form onSubmit={(e) => { e.preventDefault(); onChosen(choose(lines, picks)); }}>
      <h2>Which game?</h2>
      {lines.map((r, i) => r.status === "choose" && (
        <fieldset key={i}><legend>{r.line}</legend>
          {r.games.map((g, k) => <label key={g.game_id} className="check"><input type="radio" name={`line${i}`} checked={(picks[i] ?? 0) === k} onChange={() => setPicks({ ...picks, [i]: k })} />{g.title}, {fmtEt(g.start)}</label>)}
        </fieldset>
      ))}
      <button className="button primary">Scan these games</button>
    </form>
  );
}
