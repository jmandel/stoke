import { Database } from "bun:sqlite";
import { join } from "node:path";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { verifyProof } from "../calendar-refresh";
import { instant } from "../import-calls";
import { clean } from "./clean";
import { narrativeOf } from "../../src/narrative";
const [base, out] = process.argv.slice(2);
const ids: number[] = await Bun.file(join(base, "calls-public.json")).json();
const db = new Database(join(base, "community.db"), { readonly: true });
db.exec("BEGIN");
const rows = db
  .query(
    "SELECT id,group_id,group_name,listserv,title,start_et,minutes,status FROM calls ORDER BY id"
  )
  .all() as any[];
function read(kind: string) {
  const row = db
    .query("select data from raw_items where kind=? and id='current'")
    .get(kind) as any;
  return (
    row && JSON.parse(Buffer.from(Bun.zstdDecompressSync(row.data)).toString())
  );
}
verifyProof(
  rows,
  ids,
  read("call-public-proof"),
  read("call-public-series") ?? []
);
db.close();
const allowed = new Set(ids);
function* records() {
  for (const row of rows) {
    if (!allowed.has(row.id)) continue;
    const start = instant(row.start_et);
    const host = clean(row.group_name);
    yield JSON.stringify({
      resourceType: "Appointment",
      id: "hl7-call-" + row.id,
      description: clean(row.title) || host,
      text: narrativeOf([
        [1, clean(row.title)],
        [0, host],
      ]),
      status: row.status === "CANCEL" ? "cancelled" : "booked",
      start,
      end: new Date(
        Date.parse(start) + 60000 * Math.max(0, row.minutes)
      ).toISOString(),
      participant: [{ actor: { display: host }, status: "accepted" }],
    }) + "\n";
  }
}
await pipeline(
  records(),
  createGzip(),
  createWriteStream(out, { flags: "wx", mode: 0o600 })
);
console.log(ids.length);
