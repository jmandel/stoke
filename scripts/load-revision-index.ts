import { revisionList } from "../src/analytics/revisions";
const port = process.argv.includes("--rehearsal") || process.env.ANALYTICS_DB_CONTAINER === "stoke-public-db-1" ? 8197 : 8196;
const root = "http://127.0.0.1:" + port + "/fhir/List/";
const rows = await Bun.stdin.json();
if (!Array.isArray(rows) || !rows.length) throw Error("Empty inventory");
const seen = new Set<string>();
const batches = [];
for (let i = 0; i < rows.length; i += 500) {
  const list = revisionList(i / 500, rows.slice(i, i + 500));
  for (const e of list.entry) {
    const key = e.item.reference + ":" + e.extension[0].valuePositiveInt;
    if (seen.has(key)) throw Error("Duplicate revision");
    seen.add(key);
  }
  batches.push(list);
}
let written = 0;
for (const list of batches) {
  const url = root + list.id;
  const before = await fetch(url);
  if (before.ok) {
    const old = await before.json();
    const norm = (e: any) =>
      [e.item.reference, e.extension[0].valuePositiveInt, e.flag.coding[0].code, e.date && Date.parse(e.date)].join(
        "/"
      );
    if (old.entry.length > list.entry.length || old.entry.some((e: any, i: number) => norm(e) !== norm(list.entry[i])))
      throw Error("Refusing to replace earlier inventory");
    if (old.entry.length === list.entry.length) continue;
  } else if (before.status !== 404) throw Error("Cannot read revision inventory");
  const response = await fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/fhir+json", Prefer: "return=minimal" },
    body: JSON.stringify(list),
  });
  await response.arrayBuffer();
  if (!response.ok) throw Error("List write failed " + response.status);
  written++;
}
console.log(rows.length, "revision records verified,", written, "changed batches");
