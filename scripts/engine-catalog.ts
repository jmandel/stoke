// Local rehearsal only. Use the owner API for a coordinated cutover.
import { FHIR_BASE } from "../src/serverOrigin";
import { SQL } from "bun";
import { checkSpaceHistory } from "../src/engine/access/space-history";
import { verifyIndex } from "../src/engine/archive";
import { upgradeCatalog } from "../src/engine/generations";

if (import.meta.main) {
  const url = URL.parse(process.env.STOKE_ENGINE_REHEARSAL ?? "");
  if (
    process.env.STOKE_DEMO !== "1" ||
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    !/^\/journey_[a-f0-9]{32}$/.test(url.pathname) ||
    url.search || url.hash
  )
    throw Error("Expected a local journey rehearsal database");
  const db = new SQL(url.href);
  try {
    await checkSpaceHistory(db, FHIR_BASE);
    const result = await upgradeCatalog(db, {
      onBatch: ({ job, processed }) => {
        if (processed === 64 || processed % 6400 === 0) console.log(job, "stage", processed);
      },
      onReconcile: ({ job, processed }) => {
        if (processed === 64 || processed % 6400 === 0) console.log(job, "reconcile", processed);
      },
    });
    console.log(result ?? "Catalog already current");
    if (result) await db`analyze index_head, indexed_term`;
    console.log("Verified", await verifyIndex(db));
  } finally {
    await db.close();
  }
}
