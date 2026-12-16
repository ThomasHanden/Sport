"use client";
/** The whole page: settings beside two tabs, Scan and Track record. */
import { useEffect, useMemo, useState } from "react";
import type { CalibrationRecord } from "@/lib/models/common";
import { DEFAULTS, makeSettings, type Settings } from "@/lib/settings";
import { keep, useSaved } from "./saved";
import { Scanner } from "./Scanner";
import { SettingsForm } from "./SettingsForm";
import { TrackRecord } from "./TrackRecord";
import { Tabs } from "./ui";

/** How long a message at the bottom stays, in milliseconds. */
const TOAST = 6000;

/** What this browser saved, or the defaults when there is nothing or it no longer fits. */
function settingsFrom(saved: string | null): Settings {
  try { return makeSettings(JSON.parse(saved ?? "{}")); } catch { return { ...DEFAULTS }; }
}

export function App({ past }: { past: CalibrationRecord }) {
  const saved = useSaved("settings"), settings = useMemo(() => settingsFrom(saved), [saved]), [open, setOpen] = useState(false), [toast, say] = useState("");
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => say(""), TOAST);
    return () => clearTimeout(timer);
  }, [toast]);
  const save = (next: Settings) => {
    keep("settings", JSON.stringify(next));
    setOpen(false);
    say("Saved. Scan again to use the new settings.");
  };
  return (
    <div className="app">
      <aside id="settings" className={open ? "open" : undefined}>
        <SettingsForm key={saved} settings={settings} onSave={save} />
      </aside>
      <main>
        <header><h1>Sports betting research</h1><button type="button" className="button menu" aria-expanded={open} aria-controls="settings" onClick={() => setOpen(!open)}>Settings</button></header>
        <Tabs label="Screens" tabs={[["Scan", <Scanner key="scan" settings={settings} past={past} />], ["Track record", <TrackRecord key="track" past={past} say={say} />]]} />
      </main>
      <div className="toast" role="status">{toast}</div>
    </div>
  );
}
