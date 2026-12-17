// Export only current decisions for the private attribution importer.
import { SQL } from "bun";
import { writeFileSync } from "node:fs";
import { installedSourceRepairs } from "../src/community/sourceRepair";
import { sourceDecisions } from "../src/engine/service/identitySource";

if (import.meta.main) {
  let db: SQL | undefined;
  try {
    const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
    if (url.hostname !== "127.0.0.1" || !/^\/journey_[a-f0-9]{32}$/.test(url.pathname) ||
        !["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash || process.argv.length !== 3)
      throw Error("Expected a disposable workspace and a new private output path");
    const repairs = installedSourceRepairs();
    if (!repairs) throw Error("Missing source repair inputs");
    db = new SQL(url.href, { max: 1 });
    const decisions = await sourceDecisions(db, repairs);
    if (!decisions.length) throw Error("No approved decisions");
    writeFileSync(process.argv[2], JSON.stringify(decisions), { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ decisions: decisions.length }));
  } catch {
    console.error("Export stopped. Check the private inputs, approval evidence and isolated workspace.");
    process.exitCode = 1;
  } finally { await db?.close(); }
}
