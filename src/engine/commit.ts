import { callScope, fromAppointment } from "../calendar/model";
import { isIdentityScope } from "../community/account";
import { subscriptionScope } from "./access/policy";
import { refreshChannel, scopeTag } from "./events/refresh";
import { requireValid, type RequiredCheck } from "./validation";
import { requireGeneration } from "./generations";
import type { SQL, TransactionSQL } from "bun";
import { randomUUID, createHash } from "node:crypto";
import { parametersFor } from "./metadata";
import { indexedValues } from "./search/text";
import { isSubsetted, parseResource, serializeResource, validateResource } from "./wire";
import type { BinaryFiles } from "./blobs";
import { binaryReceipt, collectBinaryPointers, prepareBinaries } from "./blobs";
import { dehydrateDocumentReference, hasAttachmentPointer, hydrateDocumentReferences, storeAttachmentBlobs, type AttachmentBlob } from "./blobs/attachments";
import { instanceAddress } from "./wire/address";
import { localBasePrefix, stripLocalBase } from "./search/traversal";
import { SearchError } from "./query";

export function projectRevision(
  r: any,
  version: number,
  scope?: string,
  options?: { validated?: boolean }
) {
  const key = r.resourceType + "/" + r.id;
  const body = serializeResource({
    ...r,
    meta: {
      lastUpdated: new Date().toISOString(),
      ...r.meta,
      versionId: String(version),
    },
  });
  const resource = parseResource(body);
  if (!options?.validated) validateResource(resource);
  const { resource: dehydrated, blobs, changed } = dehydrateDocumentReference(resource);
  const storedBody = changed ? serializeResource(dehydrated) : body;
  const rows = indexedValues(resource).map(
    ({ code, value, system, occurrence }, ordinal) => ({
      key,
      ordinal,
      scope: scope ?? null,
      code,
      value,
      system: system ?? null,
      occurrence: occurrence ?? null,
    })
  );
  return {
    revision: {
      key,
      version,
      body,
      recorded: resource.meta.lastUpdated,
      scope: scope ?? null,
    },
    storedBody,
    blobs,
    rows,
  };
}

export async function insertTerms(
  tx: TransactionSQL,
  rows: ReturnType<typeof projectRevision>["rows"]
) {
  // Five parameters per term. Bound statement size even for repeating elements.
  for (let i = 0; i < rows.length; i += 4096)
    await tx`insert into term ${tx(rows.slice(i, i + 4096))}`;
}

// A writer owns the resource head and has pinned the active generation.
// Compare the entire indexed tuple, including repeat boundaries and scope.
// Materializing kept ordinals lets us delete the complement and send only
// changed rows to the insert path. No UPDATE grant or digest equality needed.
export async function replaceTerms(
  tx: TransactionSQL,
  key: string,
  rows: ReturnType<typeof projectRevision>["rows"],
  incremental = rows.some(r => r.value.length >= 4096)
) {
  if (!incremental || !rows.length) {
    await tx`delete from term where key=${key}`;
    return insertTerms(tx, rows);
  }
  const same = await tx`with kept as materialized (
    select t.ordinal from term t
    join jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb)
      as n(ordinal int,code text,value text,system text,scope text,occurrence int)
      on t.ordinal=n.ordinal
    where t.key=${key} and (t.code,t.value,t.system,t.scope,t.occurrence)
      is not distinct from (n.code,n.value,n.system,n.scope,n.occurrence)
  ), removed as (
    delete from term where key=${key} and ordinal not in (select ordinal from kept)
  ) select ordinal from kept`;
  const retained = new Set(same.map((r: {ordinal:number}) => r.ordinal));
  await insertTerms(tx, rows.filter(r => !retained.has(r.ordinal)));
}

export async function append(
  tx: TransactionSQL,
  r: any,
  version: number,
  scope?: string,
  check?: RequiredCheck
) {
  const { revision, storedBody, blobs, rows } = projectRevision(r, version, scope);
  if (check !== undefined) await requireValid(check, revision.body);
  let revToInsert = revision;
  if (blobs.length) {
    const [hasBlobTable] = await tx`select to_regclass('public.attachment_blob') is not null as present`;
    if (hasBlobTable?.present) {
      await storeAttachmentBlobs(tx, blobs);
      revToInsert = { ...revision, body: storedBody };
    }
  }
  await tx`insert into revision ${tx([revToInsert])}`;
  await replaceTerms(tx, revision.key, rows);
}
type Projection = ReturnType<typeof projectRevision>;
type Change = {
  kind: string;
  revision: Omit<Projection["revision"], "body"> & { body: string | null };
  storedBody?: string | null;
  blobs?: AttachmentBlob[];
  rows: Projection["rows"];
};

// Placement rewrites many small Tasks in bounded batches under a pinned
// generation with exclusive ownership of their heads. Compare each stored
// ordinal before writing. Keep repeated values only at the same occurrence.
async function patchBatchTerms(tx: TransactionSQL, changes: Change[], prior: Change[]) {
  const desired = new Map(prior.map(c => [c.revision.key, c.rows]));
  const keys = [...desired.keys()];
  const existing: Projection["rows"] = await tx`select key,ordinal,code,value,system,scope,occurrence
    from term where key in ${tx(keys)}`;
  const kept = new Map<string, Set<number>>();
  const remove: { key: string; code: string; ordinal: number }[] = [];
  for (const { key, ordinal, code, value, system, scope, occurrence } of existing) {
    const next = desired.get(key)?.[ordinal];
    if (next && next.ordinal === ordinal && next.code === code && next.value === value &&
        next.system === system && next.scope === scope && next.occurrence === occurrence) {
      let ordinals = kept.get(key);
      if (!ordinals) kept.set(key, ordinals = new Set());
      ordinals.add(ordinal);
    } else remove.push({ key, code, ordinal });
  }
  if (remove.length) await tx`delete from term t using
    jsonb_to_recordset(${JSON.stringify(remove)}::text::jsonb) as d(key text,code text,ordinal integer)
    where t.key=d.key and t.code=d.code and t.ordinal=d.ordinal`;
  await insertTerms(tx, changes.flatMap(c =>
    c.rows.filter(row => !kept.get(row.key)?.has(row.ordinal))));
}

// PostgreSQL sees one bounded batch per layer, in dependency order.
// All version checks and writes stay in the caller's serializable transaction.
export async function persistProjections(
  tx: TransactionSQL, changes: Change[], { compareTerms = false } = {}
) {
  const fresh = changes.filter(c => c.revision.version === 1);
  const prior = changes.filter(c => c.revision.version > 1);
  if (fresh.length) {
    const heads = fresh.map(({kind,revision:r}) => ({key:r.key, kind, scope:r.scope, current_version:1}));
    await tx`insert into resource ${tx(heads)}`;
  }
  if (prior.length === 1) {
    const r = prior[0].revision;
    await tx`update resource set current_version=${r.version},deleted=${r.body === null} where key=${r.key}`;
  } else if (prior.length) {
    const updates = prior.map(({revision:r}) => ({key:r.key, version:r.version, deleted:r.body === null}));
    await tx`update resource r set current_version=u.version, deleted=u.deleted
      from jsonb_to_recordset(${JSON.stringify(updates)}::text::jsonb)
        as u(key text,version integer,deleted boolean) where r.key=u.key`;
  }
  const allBlobs = changes.flatMap(c => c.blobs ?? []);
  let useBlobs = false;
  if (allBlobs.length) {
    const [hasBlobTable] = await tx`select to_regclass('public.attachment_blob') is not null as present`;
    if (hasBlobTable?.present) {
      await storeAttachmentBlobs(tx, allBlobs);
      useBlobs = true;
    }
  }
  await tx`insert into revision ${tx(
    changes.map(c => (useBlobs && c.blobs?.length ? { ...c.revision, body: c.storedBody ?? c.revision.body } : c.revision))
  )}`;
  if (compareTerms && prior.length) return patchBatchTerms(tx, changes, prior);
  const remove: string[] = [];
  const insert: Projection["rows"] = [];
  for (const {revision:r,rows} of changes) {
    // A new head has no old terms. Keep the incremental diff for large
    // bodies where reindexing unchanged text would dominate write cost.
    if (r.version > 1 && rows.some(row => row.value.length >= 4096)) {
      await replaceTerms(tx, r.key, rows, true);
    } else {
      if (r.version > 1) remove.push(r.key);
      for (const row of rows) insert.push(row);
    }
  }
  if (remove.length) await tx`delete from term where key in ${tx(remove)}`;
  await insertTerms(tx, insert);
}

// User transactions enqueue notifications. Offline migration uses the same
// head, revision and term writes without replaying activity to subscribers.
async function persist(tx: TransactionSQL, changes: Change[]) {
  await persistProjections(tx, changes);
  await tx`insert into outbox ${tx(changes.map(({revision:{key,version}}) => ({key,version})))}`;
}

function hash(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
// Supplied by a trusted host after checking the operation and actor.
// Writes share one scope unless the calendar host grants per-call scopes.
export type Writer = {
  /** Trusted FHIR base of the reader. Never taken from a request header. */
  base?: string;
  preview?: boolean;
  /** Called on each attempt once the final identities and previous versions are locked. */
  bindEvidence?: (changes: readonly Readonly<Mutation>[]) => void;
  /** Per-call authority from calendar management only, never read from a Bundle. */
  calendar?: {
    rows: ReadonlyMap<string, { scope: string; previousScope?: string; templateScope?: string }>;
    authorizeMoves: (tx: TransactionSQL, hosts: ReadonlyMap<string, string>) => Promise<void>;
  };
  collectionParent?: {key:string;scope:string};
  files?: BinaryFiles;
  requiredCheck?: RequiredCheck;
  scope: string;
  actor: string;
  device?: string;
  key?: string;
  dependencies?: Record<string, string>;
  /** Optional transformer for the persisted idempotency receipt response (e.g. caller-ordered mixed-batch entries). */
  formatReceipt?: (response: any) => any;
};

function mutation(e: any) {
  const { method, url, ifNoneExist, ifNoneMatch, ifMatch, ifModifiedSince } =
    e.request ?? {};
  const parsed =
    typeof url === "string" &&
    /^([A-Z][A-Za-z]+)(?:\/([A-Za-z0-9.-]{1,64}))?$/.exec(url);
  if (
    !parsed ||
    !["POST", "PUT", "DELETE"].includes(method) ||
    Boolean(parsed[2]) === (method === "POST")
  )
    throw new SearchError("Expected a create, update or delete");
  const kind = parsed[1];
  if (method === "DELETE" ? !!e.resource : e.resource?.resourceType !== kind)
    throw new SearchError("Resource type does not match request");
  if (method === "PUT" && e.resource.id !== parsed[2])
    throw new SearchError("Mismatched id");
  if (
    ifModifiedSince !== undefined ||
    (ifNoneMatch !== undefined && ifNoneMatch !== "*") ||
    (ifMatch !== undefined &&
      (!/^W\/"[1-9]\d*"$/.test(ifMatch) || method === "POST")) ||
    (ifNoneMatch && ifMatch) ||
    (ifNoneExist !== undefined && method !== "POST")
  )
    throw new SearchError("Unsupported precondition");
  if (e.fullUrl !== undefined && !/^urn:uuid:[a-f0-9-]{36}$/i.test(e.fullUrl))
    throw new SearchError("Expected urn:uuid fullUrl");
  let identifier: string[] | undefined;
  if (ifNoneExist !== undefined) {
    const params = new URLSearchParams(ifNoneExist);
    identifier = params.get("identifier")?.split("|");
    if (
      params.size !== 1 ||
      identifier?.length !== 2 ||
      !identifier.every((part) => part && !/[,\\]/.test(part)) ||
      !parametersFor(kind).some(
        (p) => p.code === "identifier" && p.type === "token"
      )
    )
      throw new SearchError("Expected identifier=system|value");
  }
  return {
    kind,
    method,
    url: parsed[2] ? (url as string) : kind + "/" + randomUUID(),
    e,
    identifier,
    version: 1,
    existing: false,
    skip: false,
  };
}
type Mutation = ReturnType<typeof mutation>;
// Count logical resources once even when the identifier appears repeatedly.
// This lookup runs under serializable isolation before and after all writes.
async function conditionalTarget(
  tx: TransactionSQL,
  scope: string,
  kind: string,
  [system, value]: string[]
) {
  const rows =
    await tx`select distinct r.key from term t join resource r using(key)
    where r.kind=${kind} and r.scope=${scope} and not r.deleted
      and t.code='identifier' and t.system=${system}
      and t.folded_digest=md5(lower(${value}))::uuid and t.value=${value} limit 2`;
  if (rows.length > 1)
    throw new SearchError("Conditional create matched multiple resources", 412);
  return rows[0]?.key as string | undefined;
}

function resolveGraph(items: Mutation[], base?: string) {
  const fullUrls = new Map<string, string>();
  const targets = new Map<string, string>();
  for (const item of items) {
    const { e, url, version } = item;
    if (targets.has(url)) throw new SearchError("Duplicate transaction target");
    targets.set(url, url + "/_history/" + version);
    if (!e.fullUrl) continue;
    if (fullUrls.has(e.fullUrl)) throw new SearchError("Duplicate fullUrl");
    fullUrls.set(e.fullUrl, url);
  }
  const { walk, refs } = referenceWalker(fullUrls, targets, base);
  for (const item of items)
    if (!item.skip) walk(item.e.resource, item.kind === "Provenance");
  return refs;
}

function referenceWalker(fullUrls: Map<string, string>, targets: Map<string, string>, base?: string) {
  const prefix = localBasePrefix(base);
  const refs = new Set<string>();
  function walk(value: any, proof: boolean) {
    if (!value || typeof value !== "object") return;
    const ref = value.reference;
    if (typeof ref === "string") {
      let target = ref;
      if (ref.startsWith("urn:uuid:")) {
        const resolved = fullUrls.get(ref);
        if (!resolved)
          throw new SearchError("Unresolved transaction reference");
        target = resolved;
      }
      value.reference = proof ? targets.get(target) ?? target : target;
      const local = stripLocalBase(value.reference, prefix) ?? value.reference;
      if (instanceAddress.test(local)) refs.add(local);
      else if (/^[A-Z][a-zA-Z]+\/[A-Za-z0-9.-]+(?:\/_history\/[0-9]+)?$/.test(local))
        throw new SearchError("Missing or unavailable reference", 422);
    }
    for (const child of Object.values(value)) walk(child, proof);
  }
  return { walk, refs };
}

// Offline rehearsal. Validate a selected set of current bodies in one reader
// snapshot using the same reference rules as a subsequent transaction.
export async function checkStoredReferences(tx: TransactionSQL, keys: readonly string[], scope: string, base?: string) {
  const { walk, refs } = referenceWalker(new Map(), new Map(), base);
  for (let start = 0; start < keys.length; start += 128) {
    const batch = keys.slice(start, start + 128);
    const rows = await tx`select v.body from resource r
      join revision v on v.key=r.key and v.version=r.current_version
      where r.key in ${tx(batch)} and not r.deleted and r.scope=${scope}`;
    if (rows.length !== batch.length) throw new SearchError("Missing or unavailable rehearsal resource", 422);
    for (const row of rows) walk(JSON.parse(row.body), false);
  }
  await checkReferences(tx, refs, scope, []);
}

async function checkReferences(
  tx: TransactionSQL,
  refs: Set<string>,
  scope: string,
  deleted: string[],
  device?: string,
  parent?: Writer["collectionParent"]
) {
  if (refs.size) {
    // Use unnest(text[], text[], int[]) instead of jsonb_array_elements_text so
    // PostgreSQL sees the exact reference count instead of a hardcoded 100-row
    // estimate (which caused Hash Right Join + Seq Scan on `resource`, acquiring
    // a relation-level SIReadLock under SERIALIZABLE isolation and cascading
    // 40001 aborts across unrelated concurrent writers).
    const refList: string[] = [];
    const refKeys: string[] = [];
    const refVers: (number | null)[] = [];
    for (const ref of refs) {
      refList.push(ref);
      const cut = ref.indexOf("/_history/");
      if (cut >= 0) {
        refKeys.push(ref.slice(0, cut));
        const verStr = ref.slice(cut + "/_history/".length);
        refVers.push(verStr ? Number(verStr) : null);
      } else {
        refKeys.push(ref);
        refVers.push(null);
      }
    }
    const [missing] = await tx`select 1
      from unnest(${tx.array(refList)}::text[], ${tx.array(refKeys)}::text[], ${tx.array(refVers)}::int[]) as t(ref, ref_key, ref_ver)
      left join resource r on r.key = (t.ref_key collate "C") and
        (r.scope in ('public',${scope}) or (r.key=${parent?.key??null} and r.scope=${parent?.scope??null}) or (r.scope='authority' and r.kind='Device' and r.key=${device??null}))
      left join revision v on v.key = r.key and v.version = coalesce(t.ref_ver, r.current_version)
      where v.body is null
        and (${device ?? null}::text is null or t.ref <> ${device ?? null}) limit 1`;
    if (missing) throw new SearchError("Missing or unavailable reference", 422);
  }
  // Probe current-head incoming references via the current_reference B-tree.
  // Only same-scope references block deletion: ephemeral personal user:* scopes
  // (e.g. private List/my-agenda-*) never block deleting public resources, and
  // private scopes never leak existence via cross-scope 409 responses.
  if (deleted.length) {
    const [used] = await tx`select 1
      from public.current_reference cr
      where cr.target = any(${tx.array(deleted)}::text[])
        and cr.source_scope = ${scope}
        and not (cr.source_scope like 'user:%' and ${scope} <> cr.source_scope)
      limit 1`;
    if (used) throw new SearchError("Resource is still referenced", 409);
  }
}

// Only the trusted calendar service can supply these grants. Validate each
// destination against the serialized call and confine moves to its host.
function calendarPlan(calendar: NonNullable<Writer["calendar"]>, items: Mutation[]) {
  const moves = new Map<string, string[]>();
  const hosts = new Map<string, string>();
  const scopes = new Set<string>();
  const groups = new Map<string, { items: Mutation[]; scope: string; parent?: Writer["collectionParent"] }>();
  for (const m of items) {
    const grant = calendar.rows.get(m.url);
    const call = fromAppointment(m.e.resource);
    if (!grant || m.method !== "PUT" || !call || grant.scope !== callScope(call))
      throw new SearchError("Invalid calendar write", 403);
    const { scope, previousScope, templateScope } = grant;
    const allowed = (value: string) =>
      value === "public" ||
      value === callScope({ ...call, audience: "members" }) ||
      value === callScope({ ...call, audience: "chairs" });
    if (previousScope !== undefined && previousScope !== scope) {
      if (!allowed(previousScope) || !m.e.request.ifMatch)
        throw new SearchError("Invalid calendar move", 403);
      hosts.set(m.url, callScope({ ...call, audience: "chairs" }));
      if (!moves.has(scope)) moves.set(scope, []);
      moves.get(scope)!.push(m.url);
      scopes.add(previousScope);
    }
    scopes.add(scope);
    // A single occurrence can have a different audience from its series.
    const parent = call.series && templateScope && allowed(templateScope) && templateScope !== scope
      ? { key: "Appointment/" + call.series, scope: templateScope } : undefined;
    const group = JSON.stringify([scope, parent]);
    if (!groups.has(group)) groups.set(group, { items: [], scope, parent });
    groups.get(group)!.items.push(m);
  }
  return { groups, scopes, moves, hosts };
}

// The schema ties all revisions and index generations to the head's scope.
// Move them together after locking the heads and checking every precondition.
// Earlier revisions then share the new scope, so reads of them must also
// apply visibleCallRevision (access/calls.ts).
async function moveCalls(tx: TransactionSQL, keys: string[], scope: string) {
  await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey deferred`;
  await tx`update resource set scope=${scope} where key in ${tx(keys)}`;
  await tx`update revision set scope=${scope} where key in ${tx(keys)}`;
  await tx`update indexed_term set scope=${scope} where key in ${tx(keys)}`;
  await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey immediate`;
}

export async function transaction(db: SQL, writer: Writer, source: any) {
  const raw = serializeResource(source);
  const hasBinary = Boolean(writer.files && raw.includes('"Binary"'));
  // Ensure the object directory is bound to this database before staging
  // content-addressed blobs outside the SERIALIZABLE transaction.
  if (hasBinary) await writer.files!.bind(db);
  const staged = await prepareBinaries(raw, writer.files);
  const stagedHashes = hasBinary ? collectBinaryPointers(staged) : [];
  // Pure CPU validation BEFORE opening a PG transaction or taking write_gate/FOR UPDATE locks
  // (skipped when writer.key is set so idempotency receipt/conflict checks still run first).
  let prevalidated = false;
  if (!writer.key) {
    const pre = parseResource(staged);
    if (
      pre.resourceType !== "Bundle" ||
      pre.type !== "transaction" ||
      !Array.isArray(pre.entry) ||
      !pre.entry.length
    )
      throw new SearchError("Expected a transaction Bundle");
    const preItems = pre.entry.map(mutation);
    for (const item of preItems) {
      if (item.method !== "DELETE") validateResource(item.e.resource);
    }
    prevalidated = true;
  }
  return executeCommand(
    db,
    writer,
    "transaction",
    raw,
    async (tx) => async () => {
      if (hasBinary) {
        await writer.files!.protect(tx);
        for (const hash of stagedHashes) {
          if (!(await writer.files!.has(hash))) {
            prevalidated = false;
            return parseResource(await prepareBinaries(raw, writer.files));
          }
        }
      }
      return parseResource(staged);
    },
    undefined,
    () => prevalidated
  );
}

const taskFoldCounts = new WeakMap<SQL, number>();
const TASK_FOLD_INTERVAL = 200;

async function maybeFoldTaskCounts(db: SQL) {
  const next = (taskFoldCounts.get(db) ?? 0) + 1;
  if (next < TASK_FOLD_INTERVAL) {
    taskFoldCounts.set(db, next);
    return;
  }
  taskFoldCounts.set(db, 0);
  // Run compaction in READ COMMITTED after the writer's SERIALIZABLE
  // transaction commits, awaited inline so it never races with pool teardown.
  try {
    await db`select public.try_fold_task_counts(500)`;
  } catch {
    // Best-effort compaction; delta rows remain authoritative until folded.
  }
}

const RETRY_ADVISORY_NS = 188494;

// Run the trusted command handler again after a serialization conflict. Always
// recheck visibility before returning a receipt. Only new work needs to pass
// the original state's preconditions and construct another mutation Bundle.
export async function executeCommand(
  db: SQL,
  writer: Writer,
  command: string,
  raw: string,
  authorize: (tx: TransactionSQL) => Promise<() => any>,
  onReplay?: () => void,
  isPrevalidated?: () => boolean
) {
  const { scope, actor, device, key, dependencies } = writer;
  if (!actor || !scope) throw new SearchError("Missing write authority", 403);
  const previewDone = new Error("Validated without committing");
  // Keep private identity responses outside the ordinary workflow receipt grant.
  const prefix = isIdentityScope(scope) ? scope + ":" : "";
  const operation = key && !writer.preview ? prefix + hash([command, scope, actor, device, key]) : null;
  const digest = hash([raw]);
  // Track the specific contested target/conditional/parent keys across retries so
  // attempt >= 4 serializes ONLY the contested keys/scope via PG advisory locks,
  // never escalating write_gate to SHARE ROW EXCLUSIVE across unrelated scopes.
  const retryLockKeys = new Set<string>();
  if (writer.collectionParent?.key) retryLockKeys.add(writer.collectionParent.key);

  const runAttempt = async (tx: TransactionSQL, shouldFoldRef: { value: boolean }) => {
    // Enter before the first query takes the transaction snapshot.
    // Always use ROW EXCLUSIVE on write_gate so unrelated scopes/keys never freeze
    // each other; anti-livelock serialization on attempt >= 4 is scoped per-key/scope
    // via session advisory locks acquired before BEGIN.
    await tx`lock table write_gate in row exclusive mode`;
    await requireGeneration(tx, true);
    const prepare = await authorize(tx);
    if (operation) {
      const [previous] =
        await tx`select digest,response from receipt where operation=${operation}`;
      if (previous) {
        if (previous.digest !== digest)
          throw new SearchError("Request key already used", 409);
        onReplay?.();
        return parseResource(previous.response);
      }
    }
    const bundle = await prepare();
    if (
      bundle.resourceType !== "Bundle" ||
      bundle.type !== "transaction" ||
      !Array.isArray(bundle.entry) ||
      !bundle.entry.length
    )
      throw new SearchError("Expected a transaction Bundle");
    const items: Mutation[] = bundle.entry.map(mutation);
    for (const m of items) {
      if ((m.kind === "Subscription") !== (scope === subscriptionScope)) {
        throw new SearchError("Subscription scope mismatch", 403);
      }
    }
    // Validate pure FHIR resource shapes BEFORE acquiring FOR UPDATE row locks.
    const alreadyValidated = Boolean(isPrevalidated?.());
    if (!alreadyValidated) {
      for (const m of items) {
        if (m.method !== "DELETE") {
          try {
            validateResource(m.e.resource);
          } catch (e) {
            throw new SearchError((e as Error).message, 422);
          }
        }
      }
    }
    if (dependencies) {
      for (const [id, v] of Object.entries(dependencies).sort()) {
        const [checked] =
          await tx`select 1 from resource where key=${id} and scope in ('public',${scope}) and current_version::text=${v} and not deleted for share`;
        if (!checked)
          throw new SearchError("Authority or definition changed", 412);
      }
    }
    for (const m of items) {
      if (m.method !== "POST") retryLockKeys.add(m.url);
      if (m.identifier) {
        retryLockKeys.add(`cond:${scope}:${m.kind}:${m.identifier[0]}|${m.identifier[1]}`);
        const existing = await conditionalTarget(
          tx,
          scope,
          m.kind,
          m.identifier
        );
        if (existing) {
          m.skip = true;
          m.url = existing;
          retryLockKeys.add(existing);
        }
      }
    }
    // Conditional creates may resolve to existing keys. Lock the final
    // heads in database order across workers before checking any version.
    const heads = new Map<string, {scope:string; current_version:number; deleted:boolean}>();
    // FHIR keys are ASCII. Match JS ordering inside each chunk even on
    // databases whose default collation folds punctuation or case.
    const keys = items.map(m => m.url).sort();
    for (let i = 0; i < keys.length; i += 1024) {
      const rows = await tx`select key,scope,current_version,deleted from resource
        where key in ${tx(keys.slice(i, i + 1024))} order by key collate "C" for update`;
      for (const row of rows) heads.set(row.key, row);
    }
    const calendar = writer.calendar;
    const plan = calendar && calendarPlan(calendar, items);
    for (const m of items) {
      const row = heads.get(m.url);
      const grant = calendar?.rows.get(m.url);
      const hidden = !!row && row.scope !== (grant?.previousScope ?? grant?.scope ?? scope);
      const { ifMatch, ifNoneMatch } = m.e.request;
      // Treat out-of-scope resources identically to missing ones for If-Match
      // so PUT/DELETE with If-Match cannot distinguish nonexistent IDs (412)
      // from IDs that exist in another restricted scope (404).
      if (
        ifMatch &&
        (hidden || !row || row.deleted || ifMatch !== `W/"${row.current_version}"`)
      )
        throw new SearchError("Version precondition failed", 412);
      if (hidden)
        throw new SearchError("Resource unavailable", 404);
      m.existing = !!row && !row.deleted;
      if (ifNoneMatch && m.existing)
        throw new SearchError("Version precondition failed", 412);
      if (m.method === "DELETE" && !m.existing)
        throw new SearchError("Resource unavailable", 404);
      m.version = (row?.current_version ?? 0) + (m.skip ? 0 : 1);
    }
    if (calendar && plan?.moves.size) {
      await calendar.authorizeMoves(tx, plan.hosts);
      for (const [target, keys] of plan.moves) await moveCalls(tx, keys, target);
    }
    writer.bindEvidence?.(items);
    const refs = resolveGraph(items, writer.base);
    const [clock] = await tx`select clock_timestamp() as now`;
    const instant = clock.now.toISOString();
    const entry = [];
    const pending: Change[] = [];
    let bytes = 0;
    const canSkipRevalidate = !writer.bindEvidence;
    for (const { url, kind, method, e, version, existing, skip } of items) {
      const deleted = method === "DELETE";
      let resource;
      if (skip) {
        const [stored] =
          await tx`select body from revision where key=${url} and version=${version}`;
        resource = parseResource(stored.body);
        if (hasAttachmentPointer(stored.body)) {
          [resource] = await hydrateDocumentReferences(tx, [resource]);
        }
      } else {
        if (deleted) {
          pending.push({kind, revision:{key:url, version, scope, recorded:instant, body:null}, rows:[]});
        } else {
          resource = e.resource;
          if (existing && isSubsetted(resource))
            throw new SearchError("Cannot replace a resource with a SUBSETTED representation. Read the full version before editing.", 422);
          resource.id = url.split("/")[1];
          resource.meta = {...resource.meta, versionId:String(version), lastUpdated:instant};
          const projected = projectRevision(resource, version, calendar?.rows.get(url)?.scope ?? scope, { validated: canSkipRevalidate });
          // Page source must not disclose private response references.
          if (kind === "Composition") for (const t of projected.rows)
            if (t.code === "@form-placement") refs.add(t.value);
          if (writer.requiredCheck !== undefined)
            await requireValid(writer.requiredCheck, projected.revision.body);
          bytes += Buffer.byteLength(projected.revision.body);
          pending.push({kind, ...projected});
        }
        if (pending.length >= 256 || bytes >= 4 * 1024 * 1024) {
          await persist(tx, pending);
          pending.length = bytes = 0;
        }
      }
      entry.push({
        resource: binaryReceipt(resource),
        response: {
          status: deleted
            ? "204 No Content"
            : existing
            ? "200 OK"
            : "201 Created",
          location: url + "/_history/" + version,
          etag: `W/"${version}"`,
          lastModified: resource?.meta?.lastUpdated ?? instant,
        },
      });
    }
    if (pending.length) await persist(tx, pending);
    // Same-Bundle creates and updates were invisible during resolution.
    // Reject ambiguous identities regardless of entry order, including
    // an unconditional write that also supplies a conditional identifier.
    for (const m of items) {
      if (
        m.identifier &&
        (await conditionalTarget(tx, scope, m.kind, m.identifier)) !== m.url
      )
        throw new SearchError(
          "Conditional identifier does not select its resource",
          412
        );
    }
    const deleted = items.filter((m) => m.method === "DELETE").map((m) => m.url);
    const prefix = localBasePrefix(writer.base);
    if (prefix) deleted.push(...deleted.map(key => prefix + key));
    if (plan) {
      for (const group of plan.groups.values()) {
        const targets = plan.groups.size === 1 ? refs : resolveGraph(group.items, writer.base);
        await checkReferences(tx, targets, group.scope, [], device, group.parent);
      }
    } else {
      await checkReferences(tx, refs, scope, deleted, device, writer.collectionParent);
    }
    if (writer.preview) {
      await tx`set constraints all immediate`;
      throw previewDone;
    }
    // PostgreSQL releases the wake-up only when the write commits.
    if (plan) {
      for (const target of plan.scopes)
        if (target !== "public") await tx`select pg_notify(${refreshChannel},${scopeTag(target)})`;
    } else if (scope !== subscriptionScope && (scope !== "public" || items.some(m => m.kind === "Practitioner")) && items.some(m=>!m.skip))
      await tx`select pg_notify(${refreshChannel},${scopeTag(scope)})`;
    const response = {
      resourceType: "Bundle",
      type: "transaction-response",
      entry,
    };
    const receiptBody = writer.formatReceipt ? writer.formatReceipt(response) : response;
    if (operation)
      await tx`insert into receipt(operation,digest,response) values (${operation},${digest},${serializeResource(
        receiptBody
      )})`;
    const out = parseResource(serializeResource(response));
    if (items.some((m) => !m.skip && m.kind === "Task")) shouldFoldRef.value = true;
    return out;
  };

  // PostgreSQL serializable isolation guards conditional creation and incoming
  // reference predicates. Rebuild all local identities after a serialization retry.
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) await Bun.sleep(Math.min(120, (5 + Math.random() * 15) * 1.5 ** (attempt - 1)));
    const shouldFold = { value: false };
    try {
      let result: any;
      if (attempt >= 4 && typeof db.reserve === "function") {
        // Scoped anti-livelock serialization on the SAME pooled connection before
        // BEGIN ISOLATION LEVEL SERIALIZABLE so the snapshot is taken after the
        // previous contested writer commits, without freezing unrelated scopes/keys.
        const lockKeys = retryLockKeys.size ? [...retryLockKeys] : [`scope:${scope}`];
        const conn = await db.reserve();
        try {
          await conn`select pg_advisory_lock(${RETRY_ADVISORY_NS}, k) from (
            select distinct hashtext(key) as k
            from unnest(${conn.array(lockKeys)}::text[]) as item(key)
            order by k
          ) ordered`;
          result = await conn.begin("isolation level serializable", (tx) => runAttempt(tx, shouldFold));
        } finally {
          await conn`select pg_advisory_unlock_all()`.catch(() => {});
          conn.release();
        }
      } else {
        result = await db.begin("isolation level serializable", (tx) => runAttempt(tx, shouldFold));
      }
      if (shouldFold.value) await maybeFoldTaskCounts(db);
      return result;
    } catch (e: any) {
      if (e === previewDone) return {
        resourceType:"OperationOutcome",
        issue:[{severity:"information",code:"informational",diagnostics:"Transition validated"}],
      };
      if (!["40001", "40P01", "23505"].includes(e.errno) || attempt >= 16)
        throw e;
    }
  }
}
