/** Ask this app's own server for a step of a scan. Nothing else on the page uses the network. */
import type { Call } from "@/lib/steps";
import { clock } from "@/lib/time";

/** Answers that come from Vercel itself, before or instead of this app. */
const VERCEL: Record<number, string> = { 401: "You have been signed out of Vercel. Reload the page to sign in", 413: "The request was too large for the server", 504: "The server ran out of time" };

export const ask = (async (name, body) => {
  let answer: Response;
  try {
    answer = await fetch(`/api/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch { throw new Error("Could not reach this app's server"); }
  setClock(answer.headers.get("date"));
  const got = await answer.json().catch(() => null);
  if (answer.ok && got) return got;
  throw new Error(got?.error ?? VERCEL[answer.status] ?? `The server had a problem (${answer.status})`);
}) as Call;

/** Follow the server's clock when this computer's is wrong. Otherwise fresh prices would look old, or old ones fresh. */
function setClock(date: string | null): void {
  const ahead = Date.parse(date ?? "") - Date.now();
  clock.now = Math.abs(ahead) > 5000 ? () => Date.now() + ahead : Date.now;
}
