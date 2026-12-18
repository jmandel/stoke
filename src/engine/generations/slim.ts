import type { SQL, TransactionSQL } from "bun";
import {
  attachmentBlobDDL,
  dehydrateDocumentReference,
  hasAttachmentPointer,
  storeAttachmentBlobs,
  type AttachmentBlob,
} from "../blobs/attachments";
import { parseRevision, serializeResource } from "../wire";
import { foldAndAnalyze } from "./perf";

export const SLIM_FOLDED_DIGEST_EXPR = `case
  when code in ('_text','_content','@whole','@outline','recorded','authored','authored-on','modified','sent','received','date','period','due','when','_lastUpdated')
    or code like '@text:%'
  then null
  else md5(lower(value))::uuid
end`;

export const SLIM_EXACT_TERM_SQL =
  "create index exact_term on public.indexed_term (slot,code,folded_digest,(split_part(key,'/',1))) where folded_digest is not null";

export type TableSizeRow = {
  table: string;
  totalBytes: number;
  heapBytes: number;
  toastBytes: number;
  indexBytes: number;
  liveTuples: number;
  deadTuples: number;
};

export type IndexSizeRow = {
  index: string;
  table: string;
  bytes: number;
  scans: number;
};

export type SlimInspection = {
  database: string;
  databaseBytes: number;
  hasOwnerTermsIndex: boolean;
  needsSlimIndexedTermPkey: boolean;
  needsConditionalFoldedDigest: boolean;
  needsSlimExactTerm: boolean;
  redundantIdLastUpdatedRows: number;
  needsTaskTermsViewUpdate: boolean;
  needsCurrentReferenceSlim: boolean;
  needsAttachmentBlobTable: boolean;
  inlineDocRefRevisions: number;
  inlineDocRefBytes: number;
  needsRevisionToastTarget: boolean;
  deadTupleTables: string[];
  needsWork: boolean;
  tables: TableSizeRow[];
  topIndexes: IndexSizeRow[];
};

export type SlimApplyOptions = {
  compact?: boolean;
  docRefBatchSize?: number;
  deleteBatchSize?: number;
  log?: (msg: string) => void;
};

export type SlimApplyReport = {
  changed: boolean;
  compact: boolean;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  docRefRevisionsDehydrated: number;
  docRefUniqueBlobsWritten: number;
  redundantTermsDeleted: number;
  reindexedTables: string[];
  compactedTables: string[];
  guidance: string[];
  before: SlimInspection;
  after: SlimInspection;
};

export async function inspectSlimming(db: SQL): Promise<SlimInspection> {
  return db.begin("isolation level repeatable read read only", async (tx) => {
    await tx`set local row_security=off`;
    const [dbInfo] = await tx`select current_database() as name, pg_database_size(current_database())::bigint as bytes`;

    const tableRows = await tx`
      select
        c.relname as table,
        pg_total_relation_size(c.oid)::bigint as total_bytes,
        pg_relation_size(c.oid)::bigint as heap_bytes,
        coalesce(pg_total_relation_size(c.reltoastrelid), 0)::bigint as toast_bytes,
        pg_indexes_size(c.oid)::bigint as index_bytes,
        coalesce(s.n_live_tup, 0)::bigint as live_tuples,
        coalesce(s.n_dead_tup, 0)::bigint as dead_tuples
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      left join pg_stat_user_tables s on s.relid = c.oid
      where n.nspname = 'public' and c.relkind in ('r','p')
      order by pg_total_relation_size(c.oid) desc
    `;

    const indexRows = await tx`
      select
        i.relname as index,
        t.relname as table,
        pg_relation_size(i.oid)::bigint as bytes,
        coalesce(s.idx_scan, 0)::bigint as scans
      from pg_index x
      join pg_class i on i.oid = x.indexrelid
      join pg_class t on t.oid = x.indrelid
      join pg_namespace n on n.oid = t.relnamespace
      left join pg_stat_user_indexes s on s.indexrelid = i.oid
      where n.nspname = 'public'
      order by pg_relation_size(i.oid) desc
      limit 25
    `;

    const [hasOwnerTerms] = await tx`select to_regclass('public.owner_terms') is not null as present`;
    const [pkDef] = await tx`select pg_get_indexdef(to_regclass('public.indexed_term_pkey')) as def`;
    const [exactDef] = await tx`select pg_get_indexdef(to_regclass('public.exact_term')) as def`;
    const [foldedDef] = await tx`
      select pg_get_expr(d.adbin, d.adrelid) as expr
      from pg_attribute a
      join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where a.attrelid = to_regclass('public.indexed_term')
        and a.attname = 'folded_digest' and not a.attisdropped
    `;

    const [hasIndexedTerm] = await tx`select to_regclass('public.indexed_term') is not null as present`;
    let redundantIdLastUpdatedRows = 0;
    if (hasIndexedTerm?.present) {
      // Check existence quickly first via exact_term/indexed_term, then count if present.
      const [anyRedundant] = await tx`
        select 1 from public.indexed_term where code in ('_id', '_lastUpdated') limit 1
      `;
      if (anyRedundant) {
        const [cnt] = await tx`
          select count(*)::bigint as n from public.indexed_term where code in ('_id', '_lastUpdated')
        `;
        redundantIdLastUpdatedRows = Number(cnt?.n ?? 0);
      }
    }

    const [taskTermsDef] = await tx`select pg_get_viewdef(to_regclass('public.task_terms')) as def`;
    const needsTaskTermsViewUpdate = Boolean(taskTermsDef?.def && taskTermsDef.def.includes("'_lastUpdated'"));

    const [hasCurRef] = await tx`select to_regclass('public.current_reference') is not null as present`;
    const [hasCurRefPk] = await tx`select to_regclass('public.current_reference_pkey') is not null as present`;
    const [hasCurRefTarget] = await tx`select to_regclass('public.current_reference_target') is not null as present`;
    const needsCurrentReferenceSlim = Boolean(
      hasCurRef?.present && (hasCurRefPk?.present || !hasCurRefTarget?.present)
    );

    const [hasAttBlob] = await tx`
      select (to_regclass('public.attachment_blob') is not null
        and to_regprocedure('public.fetch_attachment_blobs(text[])') is not null) as present
    `;

    const [docRefStats] = await tx`
      select
        count(*)::bigint as n,
        coalesce(sum(pg_column_size(body)::bigint), 0)::bigint as bytes
      from public.revision
      where key >= 'DocumentReference/' and key < 'DocumentReference0'
        and body is not null
        and strpos(body, '"data":"') > 0
        and coalesce(length(substring(body from '"data":"([A-Za-z0-9+/=]+)"')), 0) >= 256
    `;

    const [revOpts] = await tx`
      select reloptions from pg_class where oid = to_regclass('public.revision')
    `;
    const opts: string[] = revOpts?.reloptions ?? [];
    const needsRevisionToastTarget = !opts.some((o) => o === "toast_tuple_target=128");

    const hasOwnerTermsIndex = Boolean(hasOwnerTerms?.present);
    const needsSlimIndexedTermPkey = Boolean(
      hasIndexedTerm?.present && (!pkDef?.def || !pkDef.def.includes("(slot, key, code, ordinal)"))
    );
    const needsConditionalFoldedDigest = Boolean(
      hasIndexedTerm?.present && (!foldedDef?.expr || !foldedDef.expr.includes("@text:%"))
    );
    const needsSlimExactTerm = Boolean(
      hasIndexedTerm?.present &&
        (!exactDef?.def ||
          !exactDef.def.includes("WHERE (folded_digest IS NOT NULL)") ||
          !exactDef.def.includes("split_part(key"))
    );
    const needsAttachmentBlobTable = !hasAttBlob?.present;
    const inlineDocRefRevisions = Number(docRefStats?.n ?? 0);
    const inlineDocRefBytes = Number(docRefStats?.bytes ?? 0);

    const deadTupleTables = (tableRows as any[])
      .filter((r) => Number(r.dead_tuples) >= 2000 && Number(r.dead_tuples) >= Number(r.live_tuples) * 0.02)
      .map((r) => String(r.table));

    const needsWork =
      hasOwnerTermsIndex ||
      needsSlimIndexedTermPkey ||
      needsConditionalFoldedDigest ||
      needsSlimExactTerm ||
      redundantIdLastUpdatedRows > 0 ||
      needsTaskTermsViewUpdate ||
      needsCurrentReferenceSlim ||
      needsAttachmentBlobTable ||
      inlineDocRefRevisions > 0 ||
      needsRevisionToastTarget;

    return {
      database: String(dbInfo.name),
      databaseBytes: Number(dbInfo.bytes),
      hasOwnerTermsIndex,
      needsSlimIndexedTermPkey,
      needsConditionalFoldedDigest,
      needsSlimExactTerm,
      redundantIdLastUpdatedRows,
      needsTaskTermsViewUpdate,
      needsCurrentReferenceSlim,
      needsAttachmentBlobTable,
      inlineDocRefRevisions,
      inlineDocRefBytes,
      needsRevisionToastTarget,
      deadTupleTables,
      needsWork,
      tables: (tableRows as any[]).map((r) => ({
        table: String(r.table),
        totalBytes: Number(r.total_bytes),
        heapBytes: Number(r.heap_bytes),
        toastBytes: Number(r.toast_bytes),
        indexBytes: Number(r.index_bytes),
        liveTuples: Number(r.live_tuples),
        deadTuples: Number(r.dead_tuples),
      })),
      topIndexes: (indexRows as any[]).map((r) => ({
        index: String(r.index),
        table: String(r.table),
        bytes: Number(r.bytes),
        scans: Number(r.scans),
      })),
    };
  });
}

async function dehydrateDocRefsBatched(
  db: SQL,
  batchSize: number,
  log?: (msg: string) => void
): Promise<{ revisions: number; uniqueBlobs: number }> {
  let lastKey = "DocumentReference/";
  let lastVersion = 0;
  let totalRevs = 0;
  let totalBlobs = 0;

  for (;;) {
    const batch = await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      const rows = await tx`
        select key, version, body
        from public.revision
        where key >= 'DocumentReference/' and key < 'DocumentReference0'
          and (key, version) > (${lastKey}::text collate "C", ${lastVersion}::integer)
          and body is not null
          and strpos(body, '"data":"') > 0
          and coalesce(length(substring(body from '"data":"([A-Za-z0-9+/=]+)"')), 0) >= 256
        order by key collate "C", version
        limit ${batchSize}
      `;
      if (!rows.length) return { scanned: 0, updated: 0, blobs: 0, nextKey: lastKey, nextVersion: lastVersion };

      const blobs: AttachmentBlob[] = [];
      const updates: { key: string; version: number; body: string }[] = [];
      for (const row of rows as Array<{ key: string; version: number; body: string }>) {
        if (hasAttachmentPointer(row.body)) continue;
        const parsed = parseRevision(row.body);
        const { resource, blobs: rowBlobs, changed } = dehydrateDocumentReference(parsed);
        if (!changed) continue;
        blobs.push(...rowBlobs);
        updates.push({ key: row.key, version: row.version, body: serializeResource(resource) });
      }

      let storedBlobs = 0;
      if (blobs.length) {
        storedBlobs = await storeAttachmentBlobs(tx, blobs);
      }
      if (updates.length) {
        // Update in sub-chunks so single JSONB payload stays modest in 1280m RAM.
        for (let i = 0; i < updates.length; i += 100) {
          const chunk = updates.slice(i, i + 100);
          await tx`
            update public.revision r
            set body = u.body
            from jsonb_to_recordset(${JSON.stringify(chunk)}::text::jsonb)
              as u(key text, version integer, body text)
            where r.key = (u.key collate "C") and r.version = u.version
          `;
        }
      }

      const tail = rows[rows.length - 1] as { key: string; version: number };
      return {
        scanned: rows.length,
        updated: updates.length,
        blobs: storedBlobs,
        nextKey: tail.key,
        nextVersion: tail.version,
      };
    });

    if (batch.scanned === 0) break;
    lastKey = batch.nextKey;
    lastVersion = batch.nextVersion;
    totalRevs += batch.updated;
    totalBlobs += batch.blobs;
    if (log && totalRevs > 0 && totalRevs % (batchSize * 10) < batchSize) {
      log(`[slim] dehydrated ${totalRevs} DocumentReference revisions (last=${lastKey}#v${lastVersion})...`);
    }
    if (batch.scanned < batchSize) break;
  }

  return { revisions: totalRevs, uniqueBlobs: totalBlobs };
}

async function deleteRedundantTermsBatched(
  db: SQL,
  batchSize: number,
  log?: (msg: string) => void
): Promise<number> {
  let deletedTotal = 0;
  for (const targetCode of ["_id", "_lastUpdated"] as const) {
    for (;;) {
      const deleted = await db.begin(async (tx) => {
        await tx`set local row_security=off`;
        const rows = await tx`
          with victim as (
            select ctid from public.indexed_term
            where code = ${targetCode}
            limit ${batchSize}
          ), gone as (
            delete from public.indexed_term t
            using victim v
            where t.ctid = v.ctid
            returning 1
          )
          select count(*)::int as n from gone
        `;
        return Number(rows[0]?.n ?? 0);
      });
      deletedTotal += deleted;
      if (log && deleted > 0 && deletedTotal % (batchSize * 10) < batchSize) {
        log(`[slim] deleted ${deletedTotal.toLocaleString()} redundant _id/_lastUpdated indexed_term rows...`);
      }
      if (deleted < batchSize) break;
    }
  }
  return deletedTotal;
}

async function normalizeTermOrdinals(db: SQL, log?: (msg: string) => void): Promise<void> {
  // After removing _id and _lastUpdated, keep ordinals contiguous (0..N-1 per slot,key)
  // so archive verifyIndex() matches fresh indexedValues() extraction 100%.
  // Fast path: keys without @repeat and with min(ordinal)=2 simply shift ordinal -= 2.
  log?.("[slim] normalizing indexed_term ordinals...");
  await db.begin(async (tx) => {
    await tx`set local row_security=off`;
    await tx`set local work_mem = '32MB'`;
    // 1. Identify keys with @repeat (e.g. Group) or any non-standard layout before bulk shift.
    const special = await tx`
      select slot, key
      from public.indexed_term
      group by slot, key
      having not (min(ordinal) = 2 and max(ordinal) = count(*) + 1)
        and not (min(ordinal) = 0 and max(ordinal) = count(*) - 1)
    `;
    const specialSet = new Set((special as Array<{ slot: string; key: string }>).map((r) => `${r.slot}|${r.key}`));
    const alreadyZero = await tx`
      select count(*)::bigint as n from (
        select 1 from public.indexed_term
        group by slot, key
        having min(ordinal) = 0 and max(ordinal) = count(*) - 1
      ) s
    `;
    const zeroCount = Number(alreadyZero[0]?.n ?? 0);
    if (zeroCount === 0 && specialSet.size === 0) {
      // Every single key has min(ordinal)=2 and contiguous ordinals -> 1 streaming heap pass!
      await tx`update public.indexed_term set ordinal = ordinal - 2`;
    } else if (zeroCount === 0) {
      // Shift all non-special keys in 1 pass, then renumber special keys via window function.
      const specialKeys = [...new Set((special as Array<{ key: string }>).map((r) => r.key))];
      await tx`
        update public.indexed_term
        set ordinal = ordinal - 2
        where not (key = any(${tx.array(specialKeys)}::text[]))
      `;
    } else {
      await tx`
        with shifted as (
          select slot, key
          from public.indexed_term
          group by slot, key
          having min(ordinal) = 2 and max(ordinal) = count(*) + 1
        )
        update public.indexed_term t
        set ordinal = t.ordinal - 2
        from shifted s
        where t.slot = s.slot and t.key = s.key
      `;
    }
    if (special.length) {
      log?.(`[slim] renumbering ${special.length} special/gapped keys...`);
      for (let i = 0; i < special.length; i += 2000) {
        const chunk = special.slice(i, i + 2000);
        await tx`
          with targets as (
            select (x.slot)::uuid as slot, (x.key collate "C") as key
            from jsonb_to_recordset(${JSON.stringify(chunk)}::text::jsonb) as x(slot text, key text)
          ), ranked as (
            select t.ctid, (row_number() over (partition by t.slot, t.key order by t.ordinal) - 1)::int as next_ord
            from public.indexed_term t
            join targets g on g.slot = t.slot and g.key = t.key
          )
          update public.indexed_term t
          set ordinal = r.next_ord
          from ranked r
          where t.ctid = r.ctid and t.ordinal <> r.next_ord
        `;
      }
    }
  });
}

async function refreshTermViewAndFoldedDigest(tx: TransactionSQL) {
  // Capture existing grants on public.term before recreating view around column replacement.
  const grants = await tx`
    select grantee, privilege_type
    from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'term'
      and grantee <> current_user
  `;
  const [hasDateCols] = await tx`
    select exists(
      select from pg_attribute
      where attrelid = to_regclass('public.indexed_term')
        and attname = 'date_low' and not attisdropped
    ) as present
  `;

  await tx`drop view if exists public.term`;
  await tx.unsafe(`
    alter table public.indexed_term
      drop column if exists folded_digest,
      add column folded_digest uuid generated always as (${SLIM_FOLDED_DIGEST_EXPR}) stored
  `).simple();

  const cols = hasDateCols?.present
    ? "key,ordinal,code,value,system,folded_digest,scope,occurrence,words,date_low,date_high"
    : "key,ordinal,code,value,system,folded_digest,scope,occurrence,words";
  await tx.unsafe(`
    create view public.term with (security_invoker=true) as
      select ${cols} from public.indexed_term
      where slot=(select active from public.index_state)
      with local check option
  `).simple();
  await tx`grant select on public.term to engine_reader`;
  for (const g of grants as Array<{ grantee: string; privilege_type: string }>) {
    if (!/^[a-zA-Z0-9_$-]+$/.test(g.grantee)) continue;
    if (!["SELECT", "INSERT", "UPDATE", "DELETE"].includes(g.privilege_type)) continue;
    await tx.unsafe(`grant ${g.privilege_type} on public.term to "${g.grantee}"`).simple();
  }
}

export async function applySlimming(
  db: SQL,
  options: SlimApplyOptions = {}
): Promise<SlimApplyReport> {
  const compact = options.compact ?? true;
  const docRefBatchSize = options.docRefBatchSize ?? 400;
  const deleteBatchSize = options.deleteBatchSize ?? 50_000;
  const log = options.log;

  const before = await inspectSlimming(db);
  let changed = false;
  let docRefRevisionsDehydrated = 0;
  let docRefUniqueBlobsWritten = 0;
  let redundantTermsDeleted = 0;
  const reindexedTables: string[] = [];
  const compactedTables: string[] = [];
  const guidance: string[] = [];

  // 1. Install attachment_blob table & SECURITY DEFINER fetch helper.
  if (before.needsAttachmentBlobTable) {
    log?.("[slim] installing public.attachment_blob table and fetch_attachment_blobs()...");
    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      await tx.unsafe(attachmentBlobDDL).simple();
    });
    changed = true;
  }

  // 2. Refresh task_terms view so task_listing uses revision.recorded instead of _lastUpdated term.
  if (before.needsTaskTermsViewUpdate) {
    log?.("[slim] updating public.task_terms view to read updated_at from revision.recorded...");
    const viewSql = await Bun.file(import.meta.dir + "/../search/task-terms-view.sql").text();
    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      await tx.unsafe(viewSql).simple();
    });
    changed = true;
  }

  // 3. Set revision toast_tuple_target = 128 so ~1 KB Provenance & QuestionnaireResponse bodies compress inline.
  if (before.needsRevisionToastTarget) {
    log?.("[slim] setting public.revision toast_tuple_target = 128...");
    await db`alter table public.revision set (toast_tuple_target = 128)`;
    changed = true;
  }

  // 4. Losslessly dehydrate inline DocumentReference attachment.data payloads into attachment_blob.
  if (before.inlineDocRefRevisions > 0) {
    log?.(`[slim] dehydrating ~${before.inlineDocRefRevisions} DocumentReference revisions into attachment_blob...`);
    const res = await dehydrateDocRefsBatched(db, docRefBatchSize, log);
    docRefRevisionsDehydrated = res.revisions;
    docRefUniqueBlobsWritten = res.uniqueBlobs;
    if (res.revisions > 0) changed = true;
    log?.(`[slim] dehydrated ${res.revisions} DocumentReference revisions (${res.uniqueBlobs} batch blob writes).`);
  }

  // 5. Slim current_reference: replace 775 MB (target, source_key) PK with B-tree deduplicated (target) index.
  if (before.needsCurrentReferenceSlim) {
    log?.("[slim] slimming public.current_reference indexes and reference extractor...");
    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      await tx.unsafe(`
        create or replace function public.extract_current_references(doc text)
        returns setof text language sql immutable strict parallel safe
        set search_path=pg_catalog,pg_temp
        begin atomic
          select distinct r.ref
          from jsonb_path_query(doc::jsonb, 'lax $.**.reference') as elem,
               lateral (select elem #>> '{}' as ref) r
          where jsonb_typeof(elem) = 'string'
            and r.ref is not null
            and left(r.ref, 1) <> '#'
            and strpos(r.ref, '/_history/') = 0;
        end;
        create or replace function public.sync_current_references_revision() returns trigger
        language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
        declare
          head_deleted boolean;
          head_scope text;
        begin
          select deleted, scope into head_deleted, head_scope
          from public.resource where key = new.key and current_version = new.version;
          if not found then return null; end if;
          delete from public.current_reference where source_key = new.key;
          if not head_deleted and new.body is not null then
            insert into public.current_reference(target, source_key, source_scope)
            select target, new.key, head_scope
            from public.extract_current_references(new.body) as target;
          end if;
          return null;
        end $$;
        create or replace function public.sync_current_references_resource() returns trigger
        language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
        declare
          rev_body text;
        begin
          if new.deleted then
            delete from public.current_reference where source_key = new.key;
            return null;
          end if;
          if old.deleted or old.current_version <> new.current_version then
            select body into rev_body from public.revision
            where key = new.key and version = new.current_version;
            if found then
              delete from public.current_reference where source_key = new.key;
              if rev_body is not null then
                insert into public.current_reference(target, source_key, source_scope)
                select target, new.key, new.scope
                from public.extract_current_references(rev_body) as target;
              end if;
            end if;
          end if;
          return null;
        end $$;
        delete from public.current_reference where left(target, 1) = '#';
      `).simple();
    });

    if (compact) {
      await db`alter table public.current_reference drop constraint if exists current_reference_pkey`;
      await db`create index if not exists current_reference_target on public.current_reference (target)`;
    } else {
      await db`create index concurrently if not exists current_reference_target on public.current_reference (target)`;
      await db`alter table public.current_reference drop constraint if exists current_reference_pkey`;
    }
    reindexedTables.push("current_reference");
    changed = true;
  }

  // 6. Slim indexed_term:
  //    - remove _id & _lastUpdated rows (~20% of rows)
  //    - drop redundant owner_terms (1.87 GB) & upgrade PK to (slot, key, code, ordinal)
  //    - conditional folded_digest + partial deduplicated exact_term
  const needsTermSlim =
    before.hasOwnerTermsIndex ||
    before.needsSlimIndexedTermPkey ||
    before.needsConditionalFoldedDigest ||
    before.needsSlimExactTerm ||
    before.redundantIdLastUpdatedRows > 0;

  if (needsTermSlim) {
    if (compact) {
      log?.("[slim] slimming & compacting public.indexed_term (maintenance mode)...");
      // Snapshot existing secondary indexes (excluding pkey, owner_terms, exact_term) so we rebuild exact installed set.
      const savedSecondary = await db`
        select i.relname as name, pg_get_indexdef(i.oid) as def
        from pg_index x
        join pg_class i on i.oid = x.indexrelid
        where x.indrelid = to_regclass('public.indexed_term')
          and not x.indisprimary
          and i.relname not in ('owner_terms', 'exact_term')
        order by i.relname
      `;

      // Drop secondary indexes first so deletes/updates/rewrite avoid maintaining 6.7 GB of B-trees & GINs!
      await db`drop index if exists public.owner_terms`;
      await db`drop index if exists public.exact_term`;
      for (const idx of savedSecondary as Array<{ name: string; def: string }>) {
        await db.unsafe(`drop index if exists public."${idx.name}"`);
      }

      if (before.redundantIdLastUpdatedRows > 0) {
        // Drop PK before deleting + renumbering ordinals so there are zero unique-index collisions or maintenance costs.
        await db`alter table public.indexed_term drop constraint if exists indexed_term_pkey`;
        log?.(`[slim] deleting ${before.redundantIdLastUpdatedRows} _id/_lastUpdated rows from indexed_term (single streaming pass)...`);
        const [delRes] = await db.begin(async (tx) => {
          await tx`set local row_security=off`;
          return tx`with gone as (
            delete from public.indexed_term where code in ('_id', '_lastUpdated') returning 1
          ) select count(*)::bigint as n from gone`;
        });
        redundantTermsDeleted = Number(delRes?.n ?? 0);
        log?.(`[slim] deleted ${redundantTermsDeleted.toLocaleString()} redundant rows.`);
        await normalizeTermOrdinals(db, log);
      } else if (before.needsSlimIndexedTermPkey) {
        await db`alter table public.indexed_term drop constraint if exists indexed_term_pkey`;
      }

      // Replacing folded_digest generated column rewrites the entire heap in ONE sequential pass,
      // reclaiming 100% of dead tuples (old + deleted + renumbered) without a separate VACUUM FULL!
      if (before.needsConditionalFoldedDigest) {
        log?.("[slim] rewriting indexed_term with conditional folded_digest (compacts heap in one pass)...");
        await db.begin(async (tx) => {
          await tx`set local row_security=off`;
          await refreshTermViewAndFoldedDigest(tx);
        });
        compactedTables.push("indexed_term");
      } else {
        log?.("[slim] running VACUUM FULL public.indexed_term...");
        await db`vacuum full public.indexed_term`;
        compactedTables.push("indexed_term");
      }

      // Rebuild compact PK (slot, key, code, ordinal) — serves BOTH PK and owner_terms!
      const [hasPkNow] = await db`select to_regclass('public.indexed_term_pkey') is not null as present`;
      if (!hasPkNow?.present) {
        log?.("[slim] building primary key indexed_term_pkey (slot, key, code, ordinal)...");
        await db`set maintenance_work_mem = '128MB'`;
        await db`alter table public.indexed_term add primary key (slot, key, code, ordinal)`;
      }

      // Build partial deduplicated exact_term
      log?.("[slim] building partial deduplicated exact_term...");
      await db`set maintenance_work_mem = '128MB'`;
      await db.unsafe(SLIM_EXACT_TERM_SQL);

      // Rebuild all remaining secondary indexes cleanly (zero bloat!)
      for (const idx of savedSecondary as Array<{ name: string; def: string }>) {
        log?.(`[slim] rebuilding ${idx.name}...`);
        await db.unsafe(idx.def);
      }
      reindexedTables.push("indexed_term");
      changed = true;
    } else {
      // Online-friendly non-blocking path (--no-compact):
      log?.("[slim] slimming public.indexed_term in online mode (--no-compact)...");
      if (before.redundantIdLastUpdatedRows > 0) {
        redundantTermsDeleted = await deleteRedundantTermsBatched(db, deleteBatchSize, log);
        changed = true;
      }
      if (before.hasOwnerTermsIndex && !before.needsSlimIndexedTermPkey) {
        await db`drop index concurrently if exists public.owner_terms`;
        changed = true;
      } else if (before.hasOwnerTermsIndex) {
        // Build new unique index concurrently before swapping PK so readers always have (slot, key, code)!
        await db`create unique index concurrently if not exists indexed_term_pkey_slim on public.indexed_term (slot, key, code, ordinal)`;
        await db.begin(async (tx) => {
          await tx`alter table public.indexed_term drop constraint if exists indexed_term_pkey`;
          await tx`alter table public.indexed_term add constraint indexed_term_pkey primary key using index indexed_term_pkey_slim`;
        });
        await db`drop index concurrently if exists public.owner_terms`;
        changed = true;
      }
      if (before.needsSlimExactTerm && !before.needsConditionalFoldedDigest) {
        await db`create index concurrently if not exists exact_term_slim on public.indexed_term (slot,code,folded_digest,(split_part(key,'/',1))) where folded_digest is not null`;
        await db`drop index concurrently if exists public.exact_term`;
        await db`alter index public.exact_term_slim rename to exact_term`;
        changed = true;
      } else if (before.needsConditionalFoldedDigest) {
        guidance.push(
          "Conditional folded_digest column rewrite requires an ACCESS EXCLUSIVE lock; run with default --apply (compact mode) during a maintenance window to shrink exact_term and reclaim heap bloat."
        );
      }
      guidance.push(
        "Online mode left dead tuples in place; run VACUUM (VERBOSE, ANALYZE) public.indexed_term, public.revision and REINDEX TABLE CONCURRENTLY public.indexed_term, public.revision (or run --apply with compaction during a maintenance window) to return disk space to the OS."
      );
    }
  }

  // 7. Compact revision (applies toast_tuple_target=128 + reclaims dehydrated DocRef TOAST space)
  //    and compact other tables with substantial dead tuples / TOAST bloat.
  if (compact) {
    const compactList = new Set<string>();
    if (docRefRevisionsDehydrated > 0 || before.needsRevisionToastTarget) compactList.add("revision");
    if (before.needsCurrentReferenceSlim) compactList.add("current_reference");
    for (const t of before.deadTupleTables) {
      if (t !== "indexed_term") compactList.add(t);
    }
    // Always check composition_header TOAST bloat and refresh stats on key tables
    // so fresh pg_basebackup clones with reset pg_stat_user_tables still compact in one pass.
    await foldAndAnalyze(db);
    const refreshed = await inspectSlimming(db);
    for (const t of refreshed.deadTupleTables) {
      if (t !== "indexed_term") compactList.add(t);
    }
    const compHeader = refreshed.tables.find((t) => t.table === "composition_header");
    if (compHeader && compHeader.toastBytes > 50 * 1024 * 1024 && compHeader.deadTuples > 0) {
      compactList.add("composition_header");
    }

    for (const tbl of compactList) {
      if (!/^[a-z_][a-z0-9_]*$/.test(tbl)) continue;
      log?.(`[slim] running VACUUM FULL public.${tbl}...`);
      await db.unsafe(`vacuum full public."${tbl}"`);
      compactedTables.push(tbl);
      changed = true;
    }
  } else {
    if (docRefRevisionsDehydrated > 0 || before.needsRevisionToastTarget) {
      await db`vacuum (analyze) public.revision`;
      guidance.push(
        "To compress existing Provenance/QuestionnaireResponse rows under toast_tuple_target=128 and reclaim DocumentReference TOAST space to OS disk, run VACUUM FULL public.revision (or pg_repack) during a maintenance window."
      );
    }
  }

  // 8. Fold task counts, ANALYZE all core/derived tables, and rotate index_state.stamp.
  log?.("[slim] running fold_task_counts() + ANALYZE...");
  await foldAndAnalyze(db);
  await db`analyze public.attachment_blob`;

  if (changed) {
    const [hasState] = await db`select to_regclass('public.index_state') is not null as present`;
    if (hasState?.present) {
      await db`update public.index_state set stamp = gen_random_uuid()`;
    }
  }

  const after = await inspectSlimming(db);
  return {
    changed,
    compact,
    beforeBytes: before.databaseBytes,
    afterBytes: after.databaseBytes,
    savedBytes: before.databaseBytes - after.databaseBytes,
    docRefRevisionsDehydrated,
    docRefUniqueBlobsWritten,
    redundantTermsDeleted,
    reindexedTables,
    compactedTables,
    guidance,
    before,
    after,
  };
}
