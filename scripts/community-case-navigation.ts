// Offline only. Emit a fresh proposed private approval input. The existing
// Community build checks each stamp again before including any public link.
import { SQL } from "bun";
import { writeFileSync } from "node:fs";
import { reviewScope } from "../src/community/account";
import { installedNavigation, type Navigation } from "../src/community/profileNavigation";
import { identityTracker } from "../src/community/identityReview";
import { taskTrackerId } from "../src/model";
import { requireGeneration } from "../src/engine/generations";
import { identityBindings } from "../src/engine/service/contact";
import { currentCandidate, navigationDecision, reconcileNavigation } from "../src/engine/service/identityNavigation";
import { parseResource } from "../src/engine/wire";

export function caseApprovals(db: SQL, navigation: Navigation, bindings: ReadonlyMap<string, number>) {
  return db.begin("isolation level repeatable read read only", async tx => {
    await requireGeneration(tx);
    const [tracker] = await tx`select key from resource where key=${identityTracker}
      and scope=${reviewScope} and not deleted`;
    if (!tracker) throw Error("The protected identity tracker is unavailable");
    const approved = new Map(navigation.approved);
    const rows = await tx`select r.key,r.current_version,v.body from resource r join revision v
      on r.key=v.key and r.current_version=v.version
      where r.scope=${reviewScope} and r.key like 'Basic/navigation-%' order by r.key`;
    for (const row of rows) {
      const result = navigationDecision(row.body, row.key);
      const [key, version] = result.approvalCase.split("/_history/");
      const [record] = await tx`select v.body from resource r join revision v
        on r.key=v.key and r.current_version=v.version where r.key=${key}
        and r.current_version=${Number(version)} and not r.deleted and r.scope=${reviewScope}`;
      const task = record && parseResource(record.body);
      if (!task || "Basic/" + taskTrackerId(task) !== identityTracker || task.status !== "completed" ||
          task.code?.coding?.[0]?.code !== (result.publish ? "merge-people" : "split-people") ||
          task.output?.[0]?.valueReference?.reference !== row.key + "/_history/" + row.current_version ||
          task.output?.[1]?.valueCode !== (result.publish ? "publish" : "retract") ||
          task.note?.at(-1)?.authorReference?.reference !== result.approval.reviewer ||
          task.requester?.reference === result.approval.reviewer)
        throw Error("Profile link case does not match the recorded decision");
      const approval = reconcileNavigation(navigation, result);
      if (approval) {
        const current = await currentCandidate(tx, navigation, approval.from, approval.to, bindings);
        if (!current || current.stamp !== approval.stamp)
          throw Error("Review changed profiles before export");
        approved.set(approval.from, approval);
      } else approved.delete(result.approval.from);
    }
    return [...approved.values()];
  });
}

if (import.meta.main) {
  let db: SQL | undefined;
  try {
    const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
    if (url.hostname !== "127.0.0.1" || !/^\/journey_[a-f0-9]{32}$/.test(url.pathname) ||
        !["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash || process.argv.length !== 3)
      throw Error("Expected a disposable workspace and a new private output path");
    db = new SQL(url.href, { max: 1 });
    const navigation = await installedNavigation(db);
    const bindings = identityBindings(process.env.STOKE_IDENTITY_BINDINGS);
    if (!navigation || !bindings) throw Error("Missing review inputs");
    const approvals = await caseApprovals(db, navigation, bindings);
    writeFileSync(process.argv[2], JSON.stringify(approvals), { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ approvals: approvals.length }));
  } catch {
    console.error("Export stopped. Check the isolated workspace, private inputs and approval evidence.");
    process.exitCode = 1;
  } finally {
    await db?.close();
  }
}
