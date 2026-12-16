/**
 * Copies the picks saved on this computer to the Turso database the app uses on Vercel.
 *
 *   npm run copy-record
 *
 * Put TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in .env.local first. Nothing on this computer changes. Scans already copied,
 * and scans made on Vercel, are left alone.
 */
import fs from "node:fs";
import { copyRecord } from "../lib/copy";
import { databaseFile, openFile, openStore } from "../lib/db";

async function main(): Promise<number> {
  if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
  const file = databaseFile();
  if (!process.env.TURSO_DATABASE_URL) { console.log("Add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN to .env.local first. .env.example shows how."); return 2; }
  if (!fs.existsSync(file)) { console.log(`Nothing is saved on this computer yet: ${file} does not exist.`); return 2; }
  const { scans, picks, had } = await copyRecord(await openFile(file), (await openStore())!, (text) => console.log(text));
  console.log(`Copied ${scans} scans with ${picks} picks. ${had} scans were already there.`);
  return 0;
}

process.exitCode = await main().catch((err: Error) => {
  console.error(`The copy stopped: ${err.message}\nCheck the two Turso values in .env.local, then run this again. It carries on where it stopped.`);
  return 1;
});
