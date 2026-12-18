// Direct PostgreSQL Engine loader for planned Whova imports.
// Stages blobs outside the SERIALIZABLE write tx, uses exact B-tree prefix ranges,
// chunks scope migrations and purges to 1,000 keys, streams write batches of 128,
// and verifies internal references in memory (querying PG only for external refs).
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import type { SQL, TransactionSQL } from "bun";
import { isDeepStrictEqual } from "node:util";
import { BinaryFiles } from "../../src/engine/blobs";
import { digestUrl } from "../../src/engine/blobs/pointer";
import { adminRoster, person, policyResource } from "../../src/engine/access/policy";
import { persistProjections, projectRevision } from "../../src/engine/commit";
import { requireGeneration } from "../../src/engine/generations";
import { SearchError } from "../../src/engine/query";
import { parseResource } from "../../src/engine/wire";
import { instanceAddress } from "../../src/engine/wire/address";
import { siteSettings, type SiteName } from "../../src/port/sitePolicy";
import { WHOVA_PRIVATE_SCOPE, type PlannedBlob, type PlannedResource, type WhovaImportPlan } from "./plan";

export interface ImportWhovaResult {
  site: SiteName;
  installed: boolean;
  events: number;
  blobEvents: string[];
  blobs: { count: number; bytes: number; staged: number };
  create: number;
  update: number;
  unchanged: number;
  deleted: number;
  byType: Record<string, number>;
}

// Exact resource types ever emitted by Whova (all keys start with "<Type>/whova-").
// In C collation, '-' (0x2D) is immediately followed by '.' (0x2E), giving an exact B-tree range.
const WHOVA_RESOURCE_TYPES = [
  "Appointment",
  "Basic",
  "Binary",
  "Communication",
  "DocumentReference",
  "Group",
  "List",
  "Location",
  "Media",
  "Organization",
  "OrganizationAffiliation",
  "Practitioner",
  "Questionnaire",
] as const;

const WRITE_BATCH_SIZE = 128;
const KEY_CHUNK_SIZE = 1000;
const LOCAL_REF_CANDIDATE_RE = /^[A-Z][a-zA-Z]+\/[A-Za-z0-9.-]+(?:\/_history\/[0-9]+)?$/;

function readRawBlob(sqlite: Database, sha256: string): Buffer {
  const row = sqlite
    .query<{ data: Uint8Array; codec: string }, [string]>(
      "SELECT data, codec FROM attachment_blobs WHERE sha256 = ?",
    )
    .get(sha256);
  assert(row, `Missing attachment_blob for ${sha256}`);
  const raw = row.codec === "zstd" ? Bun.zstdDecompressSync(row.data) : row.data;
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
}

function stripMeta(r: any) {
  const { meta: _meta, ...rest } = r;
  return rest;
}

/** Collect all local FHIR instance references from a resource object in memory. */
function collectLocalReferences(value: unknown, out: Set<string>) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectLocalReferences(item, out);
    return;
  }
  const obj = value as Record<string, unknown>;
  const ref = obj.reference;
  if (typeof ref === "string") {
    if (instanceAddress.test(ref)) out.add(ref);
    else if (LOCAL_REF_CANDIDATE_RE.test(ref)) throw new SearchError("Missing or unavailable reference", 422);
  }
  for (const child of Object.values(obj)) collectLocalReferences(child, out);
}

/** Stage CAS blobs outside the PG write transaction, after verifying/binding .database. */
async function stageBlobsOutsideTx(
  db: SQL,
  files: BinaryFiles,
  dbPath: string,
  blobs: readonly PlannedBlob[],
  desired: Map<string, PlannedResource>,
): Promise<number> {
  if (!blobs.length) return 0;
  // Short read-committed binding check ensures fresh empty objectsDir gets .database before staging.
  await db.begin("isolation level read committed", (tx) => files.protect(tx));
  let stagedCount = 0;
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    for (const b of blobs) {
      const raw = readRawBlob(sqlite, b.sha256);
      const staged = await files.stageBytes({ resourceType: "Binary", id: b.id, contentType: b.contentType }, raw);
      const key = `Binary/${b.id}`;
      desired.set(key, { key, scope: b.scope, resource: staged });
      stagedCount++;
    }
  } finally {
    sqlite.close();
  }
  return stagedCount;
}

/** Query existing Whova resources via exact B-tree prefix ranges + resource_scope(kind, scope). */
async function loadExistingWhovaRows(tx: TransactionSQL) {
  const rangesJson = JSON.stringify(
    WHOVA_RESOURCE_TYPES.map((t) => ({ lo: `${t}/whova-`, hi: `${t}/whova.` })),
  );
  const typesJson = JSON.stringify(WHOVA_RESOURCE_TYPES);
  return tx`
    with prefixes as (
      select lo collate "C" as lo, hi collate "C" as hi
      from jsonb_to_recordset(${rangesJson}::text::jsonb) as p(lo text, hi text)
    ),
    matched_keys as (
      select r.key
      from prefixes p
      join resource r on r.key >= p.lo and r.key < p.hi
      union
      select r.key
      from resource r
      where r.kind = any(array(select jsonb_array_elements_text(${typesJson}::text::jsonb)))
        and r.scope = ${WHOVA_PRIVATE_SCOPE}
    )
    select r.key, r.kind, r.scope, r.deleted, r.current_version, v.body
    from matched_keys m
    join resource r on r.key = m.key
    join revision v on r.key = v.key and r.current_version = v.version
  `;
}

/** Defer composite (key, scope) FKs and update resource, revision, and indexed_term in 1,000-key chunks. */
async function migrateScopesChunked(tx: TransactionSQL, migrations: readonly { key: string; scope: string }[]) {
  if (!migrations.length) return;
  const byTargetScope = new Map<string, string[]>();
  for (const { key, scope } of migrations) {
    let list = byTargetScope.get(scope);
    if (!list) byTargetScope.set(scope, (list = []));
    list.push(key);
  }
  await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey deferred`;
  try {
    for (const [targetScope, keys] of byTargetScope) {
      for (let i = 0; i < keys.length; i += KEY_CHUNK_SIZE) {
        const chunkJson = JSON.stringify(keys.slice(i, i + KEY_CHUNK_SIZE));
        await tx`
          update resource
          set scope = ${targetScope}
          where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))
        `;
        await tx`
          update revision
          set scope = ${targetScope}
          where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))
        `;
        await tx`
          update indexed_term
          set scope = ${targetScope}
          where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))
        `;
      }
    }
  } finally {
    await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey immediate`;
  }
}

/** Hard-purge whova-private keys across base and derived tables in 1,000-key chunks. */
async function purgePrivateKeysChunked(tx: TransactionSQL, keys: readonly string[]) {
  if (!keys.length) return;
  const [tables] = await tx`
    select
      to_regclass('public.event_delivery') is not null as has_event_delivery,
      to_regclass('public.outbox') is not null as has_outbox,
      to_regclass('public.appointment_listing') is not null as has_appointment_listing,
      to_regclass('public.reference_edge') is not null as has_reference_edge,
      to_regclass('public.communication_link') is not null as has_communication_link,
      to_regclass('public.text_listing') is not null as has_text_listing,
      to_regclass('public.indexed_term') is not null as has_indexed_term,
      to_regclass('public.index_head') is not null as has_index_head
  `;
  for (let i = 0; i < keys.length; i += KEY_CHUNK_SIZE) {
    const chunkJson = JSON.stringify(keys.slice(i, i + KEY_CHUNK_SIZE));
    if (tables.has_event_delivery) {
      await tx`delete from event_delivery where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    if (tables.has_outbox) {
      await tx`delete from outbox where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    if (tables.has_appointment_listing) {
      await tx`delete from appointment_listing where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    if (tables.has_reference_edge) {
      await tx`delete from reference_edge where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    if (tables.has_communication_link) {
      await tx`delete from communication_link where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    if (tables.has_text_listing) {
      await tx`delete from text_listing where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    if (tables.has_indexed_term) {
      await tx`delete from indexed_term where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    } else {
      await tx`delete from term where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    if (tables.has_index_head) {
      await tx`delete from index_head where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    }
    await tx`delete from revision where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
    await tx`delete from resource where key = any(array(select jsonb_array_elements_text(${chunkJson}::text::jsonb) collate "C"))`;
  }
}

/** Verify external (non-Whova) references in 1,000-ref chunks without re-reading Whova rows. */
async function verifyExternalReferences(tx: TransactionSQL, externalByScope: Map<string, Set<string>>) {
  for (const [scope, refs] of externalByScope) {
    if (!refs.size) continue;
    const allRefs = [...refs];
    for (let i = 0; i < allRefs.length; i += KEY_CHUNK_SIZE) {
      const chunkJson = JSON.stringify(allRefs.slice(i, i + KEY_CHUNK_SIZE));
      const [missing] = await tx`
        select 1
        from jsonb_array_elements_text(${chunkJson}::text::jsonb) t(ref)
        left join resource r
          on r.key = split_part(t.ref, '/_history/', 1) collate "C"
          and r.scope in ('public', ${scope})
        left join revision v
          on v.key = r.key
          and v.version = coalesce(nullif(split_part(t.ref, '/_history/', 2), '')::int, r.current_version)
        where v.body is null
        limit 1
      `;
      if (missing) throw new SearchError("Missing or unavailable reference", 422);
    }
  }
}

export async function importWhova(
  db: SQL,
  plan: WhovaImportPlan,
  opts: { install?: boolean; objectsDir?: string } = {},
): Promise<ImportWhovaResult> {
  const install = Boolean(opts.install);
  const files = opts.objectsDir ? new BinaryFiles(opts.objectsDir) : undefined;
  const isPublic = siteSettings(plan.site).audience === "public";

  if (install && plan.blobs.length > 0) {
    assert(files, "Set --objects DIR or STOKE_ENGINE_OBJECTS to stage Whova BinaryFiles blobs");
  }

  const desired = new Map<string, PlannedResource>();
  for (const item of plan.resources) desired.set(item.key, item);

  // Build deterministic pointer-shape Binary entries first.
  for (const b of plan.blobs) {
    const key = `Binary/${b.id}`;
    desired.set(key, {
      key,
      scope: b.scope,
      resource: {
        resourceType: "Binary",
        id: b.id,
        contentType: b.contentType,
        _data: {
          extension: [{ url: digestUrl, valueString: b.sha256 }],
        },
      },
    });
  }

  const needsPrivateScope = [...desired.values()].some((d) => d.scope === WHOVA_PRIVATE_SCOPE);
  if (isPublic) {
    assert(!needsPrivateScope, "Public stoke import must never require whova-private scope");
  }

  // Stage CAS blobs to disk BEFORE opening the SERIALIZABLE PG write transaction.
  let stagedBlobCount = 0;
  if (install && files && plan.blobs.length > 0) {
    stagedBlobCount = await stageBlobsOutsideTx(db, files, plan.dbPath, plan.blobs, desired);
  }

  // Verify internal references in-memory and collect only external refs for PG verification.
  const externalRefsByScope = new Map<string, Set<string>>();
  if (install) {
    const refsScratch = new Set<string>();
    for (const { scope, resource } of desired.values()) {
      refsScratch.clear();
      collectLocalReferences(resource, refsScratch);
      for (const ref of refsScratch) {
        const baseKey = ref.split("/_history/")[0]!;
        const internal = desired.get(baseKey);
        if (internal && !ref.includes("/_history/")) {
          // Public resources must never reference non-public targets.
          if (internal.scope !== "public" && internal.scope !== scope) {
            throw new SearchError("Missing or unavailable reference", 422);
          }
        } else {
          let set = externalRefsByScope.get(scope);
          if (!set) externalRefsByScope.set(scope, (set = new Set()));
          set.add(ref);
        }
      }
    }
  }

  return db.begin(
    install ? "isolation level serializable" : "isolation level repeatable read read only",
    async (tx) => {
      await requireGeneration(tx, install);
      await tx`set local row_security=off`;
      if (install && files && plan.blobs.length > 0) {
        await files.protect(tx);
      }

      // Ensure whova-private scope Group + authority policy exist when needed (woodear).
      const scopeChanges: any[] = [];
      const groupKey = `Group/${WHOVA_PRIVATE_SCOPE}`;
      const policyKey = `Basic/${WHOVA_PRIVATE_SCOPE}`;
      if (needsPrivateScope) {
        const [adminGroupRow] = await tx`
          select v.body
          from resource r join revision v on r.key = v.key and r.current_version = v.version
          where r.key = ${adminRoster} and r.scope = 'authority' and not r.deleted
        `;
        const adminMembers: string[] = [];
        if (adminGroupRow?.body) {
          const g = parseResource(adminGroupRow.body);
          if (Array.isArray(g?.member)) {
            for (const m of g.member) {
              const ref = m?.entity?.reference;
              if (!m?.inactive && typeof ref === "string" && person.test(ref)) {
                adminMembers.push(ref);
              }
            }
          }
        }
        const policyManagers = adminMembers.length ? [...new Set(adminMembers)].sort() : ["Practitioner/u-you"];
        const policyRes = policyResource({
          id: WHOVA_PRIVATE_SCOPE,
          scope: WHOVA_PRIVATE_SCOPE,
          root: groupKey,
          managers: policyManagers,
          readers: [{ kind: "signed-in" }],
        });
        const existingScopeRows = await tx`
          select r.key, r.scope, r.deleted, r.current_version, v.body
          from resource r join revision v on r.key = v.key and r.current_version = v.version
          where r.key in ${tx([groupKey, policyKey])}
        `;
        const byKey = new Map<string, any>(existingScopeRows.map((r: any) => [r.key, r]));
        const groupRes = { resourceType: "Group", id: WHOVA_PRIVATE_SCOPE, actual: true, type: "person" };
        for (const [key, scope, res] of [
          [groupKey, WHOVA_PRIVATE_SCOPE, groupRes],
          [policyKey, "authority", policyRes],
        ] as const) {
          const cur = byKey.get(key);
          if (!cur) {
            scopeChanges.push({ kind: res.resourceType, ...projectRevision(res, 1, scope) });
          } else if (cur.deleted || !isDeepStrictEqual(stripMeta(parseResource(cur.body)), res)) {
            scopeChanges.push({
              kind: res.resourceType,
              ...projectRevision(res, Number(cur.current_version) + 1, scope),
            });
          }
        }
      }

      if (install && scopeChanges.length) {
        await persistProjections(tx, scopeChanges);
      }

      // Inspect existing whova-* resources via bounded B-tree ranges (zero regex seq scan).
      const existingRows = await loadExistingWhovaRows(tx);
      const existing = new Map<string, any>(existingRows.map((r: any) => [r.key, r]));

      // Fast pre-pass to apply any scope migrations (with deferred FKs) before streaming revision writes.
      if (install) {
        const scopeMigrations: { key: string; scope: string }[] = [];
        for (const { key, scope } of desired.values()) {
          const cur = existing.get(key);
          if (cur && cur.scope !== scope) scopeMigrations.push({ key, scope });
        }
        await migrateScopesChunked(tx, scopeMigrations);
      }

      let create = 0;
      let update = 0;
      let unchanged = 0;
      let deleted = 0;
      const byType: Record<string, number> = {};
      const writeBatch: any[] = [];

      const flushWrites = async () => {
        if (!writeBatch.length) return;
        await persistProjections(tx, writeBatch);
        writeBatch.length = 0;
      };

      // Stream projections in 128-row batches and drop processed existing rows to avoid 4x RAM spike.
      for (const { key, scope, resource } of desired.values()) {
        byType[resource.resourceType] = (byType[resource.resourceType] ?? 0) + 1;
        const cur = existing.get(key);
        if (cur) existing.delete(key);
        if (!cur) {
          create++;
          if (install) {
            writeBatch.push({ kind: resource.resourceType, ...projectRevision(resource, 1, scope) });
            if (writeBatch.length >= WRITE_BATCH_SIZE) await flushWrites();
          }
        } else {
          const priorBody = cur.body ? stripMeta(parseResource(cur.body)) : null;
          const sameBody = !cur.deleted && priorBody !== null && isDeepStrictEqual(priorBody, resource);
          const sameScope = cur.scope === scope;
          if (sameBody && sameScope) {
            unchanged++;
          } else {
            update++;
            if (install) {
              writeBatch.push({
                kind: resource.resourceType,
                ...projectRevision(resource, Number(cur.current_version) + 1, scope),
              });
              if (writeBatch.length >= WRITE_BATCH_SIZE) await flushWrites();
            }
          }
        }
      }
      if (install) await flushWrites();

      // Remaining entries in `existing` are stale whova-* resources (e.g. woodear -> stoke or removed events).
      const tombstoneBatch: any[] = [];
      const stalePrivatePurgeKeys: string[] = [];
      const flushTombstones = async () => {
        if (!tombstoneBatch.length) return;
        await persistProjections(tx, tombstoneBatch);
        tombstoneBatch.length = 0;
      };

      for (const [key, cur] of existing) {
        if (needsPrivateScope && (key === groupKey || key === policyKey)) continue;
        if (isPublic && cur.scope === WHOVA_PRIVATE_SCOPE) {
          // Public site must contain ZERO rows in whova-private scope (enforced by transfer.sh leak gate).
          stalePrivatePurgeKeys.push(key);
          deleted++;
          continue;
        }
        if (!cur.deleted) {
          deleted++;
          if (install) {
            tombstoneBatch.push({
              kind: cur.kind,
              revision: {
                key,
                version: Number(cur.current_version) + 1,
                scope: cur.scope,
                recorded: new Date().toISOString(),
                body: null,
              },
              rows: [],
            });
            if (tombstoneBatch.length >= WRITE_BATCH_SIZE) await flushTombstones();
          }
        }
      }

      if (install) {
        await flushTombstones();
        await purgePrivateKeysChunked(tx, stalePrivatePurgeKeys);
        await verifyExternalReferences(tx, externalRefsByScope);
      }

      return {
        site: plan.site,
        installed: install,
        events: plan.eventIds.length,
        blobEvents: plan.blobEventIds,
        blobs: { count: plan.blobs.length, bytes: plan.stats.blobBytes, staged: stagedBlobCount },
        create,
        update,
        unchanged,
        deleted,
        byType,
      };
    },
  );
}
