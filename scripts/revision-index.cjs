// Produce metadata only. Never transfer the private archive to the demo host.
const { DatabaseSync } = require("node:sqlite");
const { readFileSync } = require("node:fs");
const { zstdDecompressSync } = require("node:zlib");
const [manifest, snapshot, archive] = process.argv.slice(2);
const pages = JSON.parse(readFileSync(manifest, "utf8"));
const original = new DatabaseSync(snapshot, { readOnly: true });
const history = new DatabaseSync(archive, { readOnly: true });
history.exec("PRAGMA busy_timeout=15000");
const page = original.prepare("SELECT version_number,version_when,space_key FROM pages WHERE id=? AND is_deleted=0");
const revisions = history.prepare("SELECT version,status,data FROM revisions WHERE page=? ORDER BY version DESC");
const rows = [];
function add(id, v, state, date) {
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(v) || v < 1) throw Error("Invalid revision");
  rows.push([id, v, state, state === "missing" ? null : new Date(date).toISOString()]);
}
for (const { id, version_number: v, space_key } of pages) {
  const r = page.get(id);
  if (r?.version_number !== v || r.space_key !== space_key || !r.version_when) throw Error("Manifest mismatch");
  add(id, v, "snapshot", r.version_when);
}
history.exec("BEGIN");
for (const { id, version_number: max, space_key } of pages) {
  for (const { version: v, status, data } of revisions.iterate(id)) {
    if (v >= max) throw Error("Revision outside snapshot");
    if (status !== 200) {
      add(id, v, "missing");
      continue;
    }
    const r = JSON.parse(zstdDecompressSync(data));
    if (r.id !== id || r.space !== space_key || r.version.number !== v || !r.version.when)
      throw Error("Unverified revision");
    add(id, v, "recovered", r.version.when);
  }
}
history.exec("COMMIT");
// An interrupted crawl can restart in a different order. Keep previously
// published batch offsets fixed even if new results fill an earlier gap.
if (process.argv[5]) {
  const previous = JSON.parse(readFileSync(process.argv[5], "utf8"));
  const key = r => r[0] + "/" + r[1];
  const pending = new Map(rows.map(r => [key(r),r]));
  for (const r of previous) {
    if (JSON.stringify(pending.get(key(r))) !== JSON.stringify(r))
      throw Error("Existing source revision changed");
    pending.delete(key(r));
  }
  process.stdout.write(JSON.stringify(previous.concat(Array.from(pending.values()))));
} else process.stdout.write(JSON.stringify(rows));
