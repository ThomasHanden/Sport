/** What this browser remembers between visits: the settings and the last matchups typed. */
import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
/** For a browser that won't store anything, such as one in private mode. */
const unstored = new Map<string, string>();

function listen(tell: () => void): () => void {
  listeners.add(tell);
  addEventListener("storage", tell);
  return () => { listeners.delete(tell); removeEventListener("storage", tell); };
}
function read(name: string): string | null {
  try { return unstored.get(name) ?? localStorage.getItem(name); } catch { return null; }
}

/** The text kept under a name, or null. Follows changes made in another tab. */
export const useSaved = (name: string): string | null => useSyncExternalStore(listen, () => read(name), () => null);

export function keep(name: string, text: string): void {
  try {
    localStorage.setItem(name, text);
    unstored.delete(name);
  } catch { unstored.set(name, text); }
  for (const tell of listeners) tell();
}
