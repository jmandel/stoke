// Disposable imported journey clone. No content or identifiers leave the process.
// Compare response bytes and reader latency on identical documents. Rotating
// the order prevents any one mode from always paying for the first body read.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { Engine, scopedRead } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const base = "http://localhost/fhir";
const grant = { actor: "anonymous", epoch: "public", scopes: ["public"] };
const modes = ["", "_elements=title", "_summary=true", "_summary=text", "_summary=data"];
const engine = new Engine(db, base);
type Sample = { ms: number; bytes: number };
function stats(rows: Sample[]) {
  const ms = rows.map((s) => s.ms).sort((a, b) => a - b);
  const quantile = (p: number) => Number(ms[Math.ceil(p * ms.length) - 1].toFixed(2));
  return {
    n: rows.length,
    bytes: rows.reduce((sum, s) => sum + s.bytes, 0),
    p50: quantile(0.5),
    p95: quantile(0.95),
  };
}
async function exercise(label: string, paths: string[]) {
  const samples = modes.map(() => [] as Sample[]);
  for (const [i, path] of paths.entries()) {
    let expected: string | undefined;
    for (let j = 0; j < modes.length; j++) {
      const k = (i + (process.argv.includes("--reverse") ? modes.length - 1 - j : j)) % modes.length;
      const req = new Request(
        base + "/" + path + (modes[k] ? (path.includes("?") ? "&" : "?") + modes[k] : "")
      );
      const start = performance.now();
      const response = await engine.handle(req, grant);
      assert.equal(response.status, 200);
      const bytes = await response.arrayBuffer();
      samples[k].push({ ms: performance.now() - start, bytes: bytes.byteLength });
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      const resources =
        parsed.resourceType === "Bundle" ? parsed.entry.map((x: any) => x.resource) : [parsed];
      assert.equal(resources.length, label === "read" ? 1 : 20);
      for (const r of resources) {
        assert.equal(r.resourceType, "Composition");
        if (modes[k]) assert(r.meta.tag.some((t: any) => t.code === "SUBSETTED"));
      }
      const identity = JSON.stringify(
        resources.map((r: any) => [r.id, r.meta.versionId, r.title, r.status, r.author])
      );
      if (expected !== undefined) assert(identity === expected, "Identity or required field changed");
      expected = identity;
    }
  }
  for (const [i, rows] of samples.entries())
    console.log(label, modes[i] || "full", JSON.stringify(stats(rows)));
}
try {
  const rows = await scopedRead(
    db,
    grant,
    (tx) => tx`select key from resource where kind='Composition' and not deleted order by md5(key) limit 2100`
  );
  assert.equal(rows.length, 2100);
  await exercise(
    "read",
    rows.slice(0, 100).map((r: any) => r.key)
  );
  const lists = [];
  for (let i = 100; i < 2100; i += 20) {
    const ids = rows.slice(i, i + 20).map((r: any) => r.key.split("/")[1]);
    lists.push("Composition?_count=20&_sort=_id&_id=" + ids.join(","));
  }
  await exercise("list", lists);
} finally {
  await db.close();
}
