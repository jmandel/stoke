// Read only. Compare two builds against the same idle disposable import.
// A forced generic session reproduces the slow plan without relying on how
// many times a driver has prepared the same history query on one connection.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { Engine, scopedRead } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const access = { actor: "bench", epoch: "1", scopes: ["public"] };
const engine = new Engine(db, "http://localhost/fhir");
const generic = process.argv.includes("--generic");
try {
  if (generic) await db`set plan_cache_mode=force_generic_plan`;
  await db`set statement_timeout='30s'`;
  const [{ cutoff }] = await scopedRead(db, access, tx =>
    tx`select max(recorded)-interval '10 seconds' as cutoff from revision`
  );
  assert(cutoff instanceof Date, "Expected an imported database");
  const paths = [
    "_history?_since=" + encodeURIComponent(cutoff.toISOString()),
    "Appointment/_history?",
    "Task/jira-fhir-45425/_history?",
  ];
  for (const path of paths) {
    const ms: number[] = [];
    let digest: string | undefined;
    let total: number | undefined;
    for (let i = 0; i < 6; i++) {
      const start = performance.now();
      const bundle = await engine.history(access, path + "&_count=50");
      ms.push(Math.round((performance.now() - start) * 10) / 10);
      const signature = new Bun.CryptoHasher("sha256").update(JSON.stringify(bundle.entry)).digest("hex");
      if (i) {
        assert.equal(signature, digest);
        assert.equal(bundle.total, total);
      }
      digest = signature;
      total = bundle.total;
    }
    console.log(JSON.stringify({ session: generic ? "generic" : "auto", path: path.split("?")[0], total, digest, ms }));
  }
} finally {
  await db.close();
}
