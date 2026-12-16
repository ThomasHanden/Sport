/**
 * Command line for the same engine the page uses.
 *
 *   npm run scan -- "Steelers at Jaguars" "Wizards at Celtics Dec 16"
 *   npm run grade
 *   npm run calibrate -- --league NFL
 *
 * Picks are saved where the app on this computer saves them. Settings come from data/settings.json if the Python version
 * has written one, because settings made on the page stay in the browser.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import calibration from "../sportscan/models/calibration.json";
import type { League } from "../lib/contracts";
import { openStore } from "../lib/db";
import { gradeAll, newScan, runScan, type Scan } from "../lib/flow";
import { commas } from "../lib/format";
import { Client } from "../lib/http";
import { build } from "../lib/models/build";
import { Calibration, type CalibrationRecord } from "../lib/models/common";
import { Models } from "../lib/scan";
import { DEFAULTS, makeSettings, type Settings } from "../lib/settings";
import { direct } from "../lib/steps";
import { fmtEt } from "../lib/time";
import { report } from "./report";

const USAGE = `Read-only sports betting research.

  npm run scan -- "Steelers at Jaguars" "Knicks at Celtics Jan 13"   scan one or more matchups
  npm run grade                                                      settle saved picks and grade saved forecasts
  npm run calibrate [-- --league NFL] [-- --out FILE]                rebuild the backtest and the test against past Kalshi prices`;
const CALIBRATION = path.join(import.meta.dirname, "../sportscan/models/calibration.json");

function loadSettings(): Settings {
  try { return makeSettings(JSON.parse(fs.readFileSync(path.join(process.env.SPORTSCAN_DATA || "data", "settings.json"), "utf8"))); } catch { return { ...DEFAULTS }; }
}

/** The steps, done here instead of on a server. */
function here() {
  const calib = new Calibration(calibration), store = openStore();
  return direct({ client: new Client(), calib, models: new Models(calib), store: () => store, late: () => false });
}

/** Say what is happening, on a line that is written over each time. */
function progress({ busy, share, done }: Scan): void {
  if (process.stderr.isTTY) process.stderr.write(`\r\x1b[K${done ? "" : `${Math.floor(100 * share)}%  ${busy[0] ?? ""}`.slice(0, (process.stderr.columns || 80) - 1)}`);
}

async function scan(matchups: string[]): Promise<number> {
  const call = here(), settings = loadSettings(), { lines, status } = await call("resolve", { text: matchups.join("\n"), settings }), unclear = lines.filter((r) => r.status === "choose");
  for (const r of unclear) console.log([`${r.line} matches more than one game. Add a date:`, ...r.games.map((g) => `  ${r.line} ${fmtEt(g.start)}`)].join("\n"));
  if (unclear.length) return 2;
  console.log(report(await runScan(call, newScan(lines, status, settings), progress)));
  return 0;
}

async function grade(): Promise<number> {
  const got = await gradeAll(here());
  console.log(`Settled ${got.settled} picks, ${got.open} still open, ${got.failed} could not be checked\nGraded ${commas(got.graded)} forecasts`);
  return 0;
}

async function calibrate(league: string | undefined, out: string): Promise<number> {
  if (league !== undefined && league !== "NFL" && league !== "NBA") throw new Error("--league must be NFL or NBA");
  const leagues: League[] = league ? [league] : ["NFL", "NBA"], made = await build(new Client({ retries: 7, pace: 0.8 }), calibration as CalibrationRecord, leagues, (text) => console.log(text));
  fs.writeFileSync(out, JSON.stringify(made, null, 1) + "\n");
  console.log(`Wrote ${out}`);
  return 0;
}

async function main(): Promise<number> {
  if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
  const { positionals: [command, ...matchups], values } = parseArgs({ allowPositionals: true, options: { league: { type: "string" }, out: { type: "string", default: CALIBRATION } } });
  if (command === "scan" && matchups.length) return scan(matchups);
  if (command === "grade") return grade();
  if (command === "calibrate") return calibrate(values.league, values.out);
  console.log(USAGE);
  return 2;
}

process.exitCode = await main().catch((err: Error) => { console.error(err.message); return 1; });
