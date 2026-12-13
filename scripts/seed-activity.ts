// Explicit one-time demo import. No proxy identity selection, no external destination.
import { extract } from "../src/analytics/extract";
import { history } from "../src/analytics/history";
import { chunk, seedId, tag } from "../src/analytics/archive";
const db = process.env.ANALYTICS_DB_CONTAINER || "stoke-workspace-db-1";
const port =
  db === "stoke-workspace-db-1" ? 8196 : ["stoke-public-db-1", "stoke-rehearsal-db-1"].includes(db) ? 8197 : 0;
if (!port) throw Error("Use a Stoke demo database");
const base = "http://127.0.0.1:" + port + "/fhir/";
const path = "List/" + seedId;
const check = await fetch(base + path, { redirect: "error" });
if (check.ok) {
  console.log("Activity seed already present. Leaving it intact.");
  process.exit(0);
}
if (check.status !== 404) throw Error("Unable to inspect demo activity seed");
async function put(r: any) {
  const response = await fetch(base + r.resourceType + "/" + r.id, {
    method: "PUT",
    headers: { "content-type": "application/fhir+json", Prefer: "return=minimal" },
    redirect: "error",
    body: JSON.stringify(r),
  });
  await response.arrayBuffer();
  if (!response.ok) throw Error("Failed to store " + r.resourceType + " (" + response.status + ")");
}
let rows: string[] = [],
  snapshot = "",
  at = 0,
  total = 0;
const entry: { item: { reference: string } }[] = [];
async function flush() {
  if (!rows.length) return;
  const doc = chunk(rows);
  rows = [];
  await put(doc);
  entry.push({ item: { reference: "DocumentReference/" + doc.id } });
  if (entry.length % 25 === 0) console.log("Stored", entry.length, "parts");
}
await extract(
  (s) => {
    snapshot = s;
    at = Date.parse(s);
  },
  (r, past) => {
    if (past) return;
    for (const e of history(r, at))
      if (e.meta.tag[1].code === "synthetic") {
        rows.push(JSON.stringify(e));
        total++;
      }
    if (rows.length >= 6000) return flush();
  }
);
await flush();
if (!entry.length) throw Error("No activity generated");
await put({
  resourceType: "List",
  id: seedId,
  status: "current",
  mode: "snapshot",
  title: "Stoke demo activity backstory",
  meta: { tag: [tag] },
  date: snapshot,
  entry,
});
console.log(total, "synthetic events stored across", entry.length, "R4 documents");
