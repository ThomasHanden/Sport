/** Tests never touch the real track record, the download cache or a hosted database. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.SPORTSCAN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "sportscan-test-"));
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.ODDS_API_KEY;
