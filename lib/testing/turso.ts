/** A stand-in for a hosted Turso database: the web protocol its client speaks (Hrana 2, JSON over HTTP) on a database in memory. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

interface Value { type: "null" | "integer" | "float" | "text"; value?: string | number }
interface Stmt { sql?: string; sql_id?: number; args?: Value[] }
interface Cond { type: "ok" | "error" | "not" | "and" | "or" | "is_autocommit"; step: number; cond: Cond; conds: Cond[] }
interface Ask { type: string; sql?: string; sql_id?: number; stmt: Stmt; batch: { steps: { condition?: Cond; stmt: Stmt }[] } }

const read = (v: Value): SQLInputValue => (v.type === "null" ? null : v.type === "integer" ? BigInt(v.value!) : v.value!);
const write = (x: unknown): Value => (x === null ? { type: "null" } : typeof x === "bigint" ? { type: "integer", value: String(x) } : typeof x === "number" ? { type: "float", value: x } : { type: "text", value: String(x) });

export interface FakeTurso {
  url: string;
  /** Requests so far. Each is one trip over the network. */
  trips: () => number;
  close: () => Promise<void>;
}

/** Start one that accepts only this token. */
export async function fakeTurso(token: string): Promise<FakeTurso> {
  const db = new DatabaseSync(":memory:");
  let trips = 0;
  function run({ sql, sql_id, args = [] }: Stmt, texts: Map<number, string>) {
    const q = db.prepare(sql ?? texts.get(sql_id!)!);
    q.setReadBigInts(true);
    q.setReturnArrays(true);
    const rows = q.all(...args.map(read)) as unknown as unknown[][];
    return { cols: q.columns().map((c) => ({ name: c.name, decltype: c.type })), rows: rows.map((r) => r.map(write)), affected_row_count: 0, last_insert_rowid: null };
  }
  function batch(steps: Ask["batch"]["steps"], texts: Map<number, string>) {
    const done: (object | null)[] = [], failed: (object | null)[] = [];
    const holds = (c: Cond): boolean => ({
      ok: () => done[c.step] !== null, error: () => failed[c.step] !== null, not: () => !holds(c.cond), and: () => c.conds.every(holds), or: () => c.conds.some(holds), is_autocommit: () => !db.isTransaction,
    })[c.type]();
    for (const { condition, stmt } of steps) {
      let result: object | null = null, error: object | null = null;
      if (!condition || holds(condition)) try { result = run(stmt, texts); } catch (err) { error = { message: (err as Error).message, code: "SQLITE_ERROR" }; }
      done.push(result);
      failed.push(error);
    }
    return { step_results: done, step_errors: failed };
  }
  function answer(ask: Ask, texts: Map<number, string>): object {
    const { type, sql, sql_id } = ask;
    if (type === "store_sql") texts.set(sql_id!, sql!);
    if (type === "sequence") db.exec(sql ?? texts.get(sql_id!)!);
    return { type, ...(type === "execute" ? { result: run(ask.stmt, texts) } : type === "batch" ? { result: batch(ask.batch.steps, texts) } : {}) };
  }
  const server = http.createServer(async (req, res) => {
    trips++;
    const parts: Buffer[] = [], texts = new Map<number, string>();
    for await (const part of req) parts.push(part as Buffer);
    const reply = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { error: "The token was refused" });
    if (req.method !== "POST" || req.url !== "/v2/pipeline") return reply(404, {});
    reply(200, {
      baton: null, base_url: null, results: (JSON.parse(Buffer.concat(parts).toString()).requests as Ask[]).map((ask) => {
        try { return { type: "ok", response: answer(ask, texts) }; } catch (err) { return { type: "error", error: { message: (err as Error).message, code: "SQLITE_ERROR" } }; }
      }),
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, trips: () => trips,
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => { db.close(); done(); }); }),
  };
}
