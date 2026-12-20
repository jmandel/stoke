#!/usr/bin/env bun
// Versioned, idempotent migration: canonicalize any remaining space-owned Tasks on governed
// trackers (e.g. legacy unassigned FHIR-* rows carrying EXT.issueSpace) into canonical Community
// Tasks through the engine's standard transactional persistence layer (preserving full history,
// advancing meta.versionId/ETag with If-Match optimistic locking, rebuilding all search terms,
// and recording Provenance).
//
// Usage:
//   STOKE_ENGINE_REHEARSAL=postgres://... bun run scripts/migrate-unify-issues.ts           # dry run (default)
//   STOKE_ENGINE_REHEARSAL=postgres://... bun run scripts/migrate-unify-issues.ts --apply   # apply changes
import { SQL } from "bun";
import { COMMUNITY, EXT, PROFILE_ISSUE, SYS_ISSUE_KEY, taskTrackerId } from "../src/model";
import { transaction } from "../src/engine/commit";
import { checkCommunityIssue } from "../src/engine/validation/community";
import { cloneResource, parseResource } from "../src/engine/wire";
import { autoVersion as AUTO_VERSION, operationCoding } from "../src/provenance";
import { FHIR_BASE } from "../src/serverOrigin";

const apply = process.argv.includes("--apply");
const dsn = process.env.STOKE_ENGINE_REHEARSAL || process.env.DATABASE_URL;
if (!dsn) {
  console.error("Set STOKE_ENGINE_REHEARSAL (or DATABASE_URL) to a postgres:// DSN.");
  process.exit(1);
}

const db = new SQL(dsn, { max: 2 });

try {
  // 1. Discover all governed trackers (those having at least one active authority-scope policy).
  const policyRows = await db`
    select distinct split_part(t.value, '/_history/', 1) as tracker_ref
    from term t join resource r on r.key = t.key
    where r.scope = 'authority' and t.scope = 'authority'
      and r.kind = 'Basic' and not r.deleted and t.code = 'subject'
      and t.value like 'Basic/%'`;
  const governedIds = new Set<string>(
    policyRows.map((r: any) => String(r.tracker_ref).slice("Basic/".length)),
  );

  // 2. Find active Tasks carrying EXT.issueSpace whose tracker is governed.
  const rows = await db`
    select r.key, r.scope, r.current_version, v.body
    from resource r join revision v on v.key = r.key and v.version = r.current_version
    where r.kind = 'Task' and not r.deleted
      and v.body::jsonb->'extension' @> ${JSON.stringify([{ url: EXT.issueSpace }])}::jsonb
    order by r.scope, r.key`;

  const byScope = new Map<string, { key: string; issueKey: string; version: number; next: any }[]>();
  for (const row of rows) {
    const task = parseResource(row.body);
    const trackerId = taskTrackerId(task);
    if (!trackerId || !governedIds.has(trackerId)) continue;
    const issueKey = task.identifier?.find((i: any) => i?.system === SYS_ISSUE_KEY)?.value ?? row.key;
    const next = cloneResource(task);
    next.extension = (next.extension ?? []).filter((e: any) => e?.url !== EXT.issueSpace);
    const profiles = (next.meta?.profile ?? []).filter(
      (p: any) => typeof p === "string" && p.split("|")[0] !== PROFILE_ISSUE && p.split("|")[0] !== COMMUNITY.issue,
    );
    const { versionId: _v, lastUpdated: _l, source: _s, ...keptMeta } = next.meta ?? {};
    next.meta = { ...keptMeta, profile: [...profiles, COMMUNITY.issue] };
    checkCommunityIssue(next);
    const list = byScope.get(row.scope) ?? [];
    list.push({ key: row.key, issueKey, version: row.current_version, next });
    byScope.set(row.scope, list);
  }

  const allTargets = [...byScope.values()].flat();
  console.log(`Found ${allTargets.length} legacy space-owned Task(s) on governed trackers.`);
  if (!allTargets.length) process.exit(0);

  console.log("Target issues:", allTargets.map((u) => `${u.issueKey} (${u.key}@v${u.version})`).join(", "));
  if (!apply) {
    console.log("Dry run complete (no rows modified). Pass --apply to commit versioned revisions + Provenance.");
    process.exit(0);
  }

  // 3. Commit versioned revisions + Provenance per scope using the engine's transactional commit machinery.
  //    If any Task changed concurrently since scan, If-Match rejects cleanly with 412 (zero corruption).
  const now = new Date().toISOString();
  for (const [scope, items] of byScope) {
    const entry = [
      ...items.map((u) => ({
        request: { method: "PUT", url: u.key, ifMatch: `W/"${u.version}"` },
        resource: u.next,
      })),
      ...items.map((u) => ({
        fullUrl: "urn:uuid:" + crypto.randomUUID(),
        request: { method: "POST", url: "Provenance" },
        resource: {
          resourceType: "Provenance",
          meta: { extension: [{ url: AUTO_VERSION, valueString: "target" }] },
          recorded: now,
          target: [{ reference: u.key }],
          activity: {
            coding: [operationCoding("UPDATE")],
            text: "Unify legacy space-owned Task into canonical Community issue",
          },
          agent: [{ who: { display: "scripts/migrate-unify-issues.ts" } }],
        },
      })),
    ];
    await transaction(
      db,
      { scope, actor: "migration/unify-issues", base: FHIR_BASE },
      { resourceType: "Bundle", type: "transaction", entry },
    );
    console.log(`Committed ${items.length} versioned Task revision(s) in scope "${scope}".`);
  }
} finally {
  await db.close();
}
