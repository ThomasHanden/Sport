/**
 * POST /api/<step>: one step of a scan, plain JSON in and plain JSON out. lib/steps.ts has the steps.
 *
 * Taking nothing but JSON keeps other websites out, because a browser asks before sending that to another site.
 */
import calibration from "@/sportscan/models/calibration.json";
import { BadRequest } from "@/lib/checks";
import { openStore, type Store } from "@/lib/db";
import { AT_ONCE } from "@/lib/flow";
import { Client, FetchError } from "@/lib/http";
import { Calibration } from "@/lib/models/common";
import { Models } from "@/lib/scan";
import { isStep, runStep } from "@/lib/steps";

/** Vercel ends a request after this many seconds. */
export const maxDuration = 300;
/** A step stops itself after this many milliseconds and returns what it has. */
const STOP_AFTER = 240_000;

// Kept for as long as this server stays up, so the next game doesn't read the same statistics again.
const calib = new Calibration(calibration), models = new Models(calib);
let store: Promise<Store | null> | null = null;
/** Opened once. A failure is tried again next time. */
const open = () => (store ??= openStore().catch((err) => { store = null; throw err; }));

const refuse = (status: number, error: string) => Response.json({ error }, { status });

export async function POST(request: Request, { params }: { params: Promise<{ step: string }> }): Promise<Response> {
  const end = Date.now() + STOP_AFTER, { step } = await params;
  if (!isStep(step)) return refuse(404, "There is no such step");
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return refuse(415, "Send JSON");
  let body: unknown;
  try { body = await request.json(); } catch { return refuse(400, "The request was not valid JSON"); }
  try {
    // Games are scanned side by side, so each gets a share of the request pace. Every other step runs alone.
    const client = new Client({ pace: step === "game" ? 1 / AT_ONCE : 1, deadline: end });
    return Response.json(await runStep({ client, calib, models, store: open, late: () => Date.now() >= end }, step, body));
  } catch (err) {
    if (err instanceof BadRequest) return refuse(400, err.message);
    console.error(`${step} failed:`, err);
    return err instanceof FetchError ? refuse(502, err.message) : refuse(500, "Something went wrong on the server. Its log has the details");
  }
}
