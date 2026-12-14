import { refreshChannel, scopeTag } from "./events/refresh";
import { requireValid, type RequiredCheck } from "./validation";
import { requireGeneration } from "./generations";
import type { SQL, TransactionSQL } from "bun";
import { randomUUID, createHash } from "node:crypto";
import { parametersFor } from "./metadata";
import { indexedValues } from "./search/text";
import { parseResource, serializeResource, validateResource } from "./wire";
import type { BinaryFiles } from "./blobs";
import { binaryReceipt, prepareBinaries } from "./blobs";
import { SearchError } from "./query";

export function projectRevision(r: any, version: number, scope?: string) {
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
  validateResource(resource);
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

export async function append(
  tx: TransactionSQL,
  r: any,
  version: number,
  scope?: string,
  check?: RequiredCheck
) {
  const { revision, rows } = projectRevision(r, version, scope);
  if (check !== undefined) await requireValid(check, revision.body);
  await tx`insert into revision ${tx([revision])}`;
  await tx`delete from term where key=${revision.key}`;
  await insertTerms(tx, rows);
}
type Decision = { actor: string; device?: string; key: string; bundle: any };
function hash(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
// Internal persistence boundary. Only accept change sets already authorized and
// constructed by the workflow handler. Never mount as an HTTP transaction route.
export async function commitDecision(db: SQL, scope: string, input: Decision) {
  const { actor, device, key } = input;

  const raw = serializeResource(input.bundle);

  const bundle = parseResource(raw);
  const [update, answer, proof] = bundle.entry ?? [];
  if (
    bundle.type !== "transaction" ||
    bundle.resourceType !== "Bundle" ||
    bundle.entry?.length !== 3 ||
    update?.request?.method !== "PUT" ||
    update.resource?.resourceType !== "Task" ||
    !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(update.request.url) ||
    update.request.url !== "Task/" + update.resource.id ||
    ![answer, proof].every(
      (e, i) =>
        e?.request?.method === "POST" &&
        e.request.url === ["QuestionnaireResponse", "Provenance"][i] &&
        e.resource?.resourceType === e.request.url &&
        /^urn:uuid:[\da-f-]+$/i.test(e.fullUrl)
    ) ||
    answer.fullUrl === proof.fullUrl
  )
    throw new SearchError("Expected one versioned decision");
  if (
    answer.resource.subject?.reference !== update.request.url ||
    ![update.request.url, answer.fullUrl].every((k) =>
      proof.resource.target?.some((ref: any) => ref.reference === k)
    )
  )
    throw new SearchError("Inconsistent decision graph");
  return transaction(db, { actor, device, key, scope }, bundle);
}

// Supplied by a trusted host after checking the operation and actor. A
// transaction has a single write boundary and may refer to public resources.
export type Writer = {
  preview?: boolean;
  files?: BinaryFiles;
  requiredCheck?: RequiredCheck;
  scope: string;
  actor: string;
  device?: string;
  key?: string;
  dependencies?: Record<string, string>;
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

function resolveGraph(items: Mutation[]) {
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
      if (
        /^[A-Z][a-zA-Z]+\/[A-Za-z0-9.-]+(?:\/_history\/[0-9]+)?$/.test(
          value.reference
        )
      )
        refs.add(value.reference);
    }
    for (const child of Object.values(value)) walk(child, proof);
  }
  for (const item of items)
    if (!item.skip) walk(item.e.resource, item.kind === "Provenance");
  return refs;
}

async function checkReferences(
  tx: TransactionSQL,
  refs: Set<string>,
  scope: string,
  deleted: string[],
  device?: string
) {
  if (refs.size) {
    const [missing] =
      await tx`select 1 from jsonb_array_elements_text(${JSON.stringify([
        ...refs,
      ])}::text::jsonb) t(ref)
    left join resource r on r.key=split_part(t.ref,'/_history/',1) and
      (r.scope in ('public',${scope}) or (r.scope='authority' and r.kind='Device' and r.key=${device??null}))
    left join revision v on v.key=r.key and v.version=coalesce(nullif(split_part(t.ref,'/_history/',2),'')::int,r.current_version)
    where v.body is null limit 1`;
    if (missing) throw new SearchError("Missing or unavailable reference", 422);
  }
  // Deletions are rare. Until there is a complete edge projection, check the
  // current graph including references outside the installed search parameters.
  if (deleted.length) {
    const [used] =
      await tx`select 1 from resource r join revision v on v.key=r.key and v.version=r.current_version
   where not r.deleted and exists (
     select from jsonb_path_query(v.body::jsonb,'lax $.**.reference', '{}'::jsonb, true) q(val)
     where q.val in (select value from jsonb_array_elements(${JSON.stringify(
       deleted
     )}::text::jsonb))) limit 1`;
    if (used) throw new SearchError("Resource is still referenced", 409);
  }
}
export async function transaction(db: SQL, writer: Writer, source: any) {
  const raw = serializeResource(source);
  return executeCommand(
    db,
    writer,
    "transaction",
    raw,
    async (tx) => async () => {
      if (writer.files && raw.includes('"Binary"')) await writer.files.protect(tx);
      return parseResource(await prepareBinaries(raw, writer.files));
    }
  );
}

// Run the trusted command handler again after a serialization conflict. Always
// recheck visibility before returning a receipt. Only new work needs to pass
// the original state's preconditions and construct another mutation Bundle.
export async function executeCommand(
  db: SQL,
  writer: Writer,
  command: string,
  raw: string,
  authorize: (tx: TransactionSQL) => Promise<() => any>
) {
  const { scope, actor, device, key, dependencies } = writer;
  if (!actor || !scope) throw new SearchError("Missing write authority", 403);
  const previewDone = new Error("Validated without committing");
  const operation = key && !writer.preview ? hash([command, scope, actor, device, key]) : null;
  const digest = hash([raw]);
  // PostgreSQL serializable isolation guards conditional creation and incoming
  // reference predicates. Rebuild all local identities after a serialization retry.
  for (let attempt = 0; ; attempt++) {
    if (attempt > 1) await Bun.sleep(Math.random() * 10 * 2 ** attempt);
    try {
      return await db.begin("isolation level serializable", async (tx) => {
        // Enter before the first query takes the transaction snapshot.
        // Concurrent writers share admission. A serialization retry waits
        // for earlier attempts, then runs alone across all connection pools.
        if (attempt) await tx`lock table write_gate in share row exclusive mode`;
        else await tx`lock table write_gate in row exclusive mode`;
        await requireGeneration(tx, true);
        const prepare = await authorize(tx);
        if (operation) {
          const [previous] =
            await tx`select digest,response from receipt where operation=${operation}`;
          if (previous) {
            if (previous.digest !== digest)
              throw new SearchError("Request key already used", 409);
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
        if (dependencies) {
          for (const [id, v] of Object.entries(dependencies).sort()) {
            const [checked] =
              await tx`select 1 from resource where key=${id} and scope in ('public',${scope}) and current_version::text=${v} and not deleted for share`;
            if (!checked)
              throw new SearchError("Authority or definition changed", 412);
          }
        }
        for (const m of [...items].sort((a, b) => a.url.localeCompare(b.url))) {
          if (m.identifier) {
            const existing = await conditionalTarget(
              tx,
              scope,
              m.kind,
              m.identifier
            );
            if (existing) {
              m.skip = true;
              m.url = existing;
            }
          }
          const [row] =
            await tx`select scope,current_version,deleted from resource where key=${m.url} for update`;
          if (row && row.scope !== scope)
            throw new SearchError("Resource unavailable", 404);
          const { ifMatch, ifNoneMatch } = m.e.request;
          m.existing = !!row && !row.deleted;
          if (
            (ifMatch &&
              (!m.existing || ifMatch !== `W/"${row.current_version}"`)) ||
            (ifNoneMatch && m.existing)
          )
            throw new SearchError("Version precondition failed", 412);
          if (m.method === "DELETE" && !m.existing)
            throw new SearchError("Resource unavailable", 404);
          m.version = (row?.current_version ?? 0) + (m.skip ? 0 : 1);
        }
        const refs = resolveGraph(items);
        const [clock] = await tx`select clock_timestamp() as now`;
        const instant = clock.now.toISOString();
        const entry = [];
        for (const { url, kind, method, e, version, existing, skip } of items) {
          const deleted = method === "DELETE";
          let resource;
          if (!skip) {
            if (version > 1)
              await tx`update resource set current_version=${version},deleted=${deleted} where key=${url}`;
            else
              await tx`insert into resource(key,kind,scope,current_version) values (${url},${kind},${scope},1)`;
            if (deleted) {
              await tx`insert into revision(key,version,scope,recorded) values (${url},${version},${scope},${instant})`;
              await tx`delete from term where key=${url}`;
            } else {
              resource = e.resource;
              resource.id = url.split("/")[1];
              resource.meta = {
                ...resource.meta,
                versionId: String(version),
                lastUpdated: instant,
              };
              await append(tx, resource, version, scope, writer.requiredCheck);
            }
            await tx`insert into outbox(key,version) values (${url},${version})`;
          } else {
            const [stored] =
              await tx`select body from revision where key=${url} and version=${version}`;
            resource = parseResource(stored.body);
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
        await checkReferences(
          tx,
          refs,
          scope,
          items.filter((m) => m.method === "DELETE").map((m) => m.url),
          device
        );
        if (writer.preview) {
          await tx`set constraints all immediate`;
          throw previewDone;
        }
        // PostgreSQL releases the wake-up only when the write commits.
        if ((scope !== "public" || items.some(m => m.kind === "Practitioner")) && items.some(m=>!m.skip))
          await tx`select pg_notify(${refreshChannel},${scopeTag(scope)})`;
        const response = {
          resourceType: "Bundle",
          type: "transaction-response",
          entry,
        };
        if (operation)
          await tx`insert into receipt(operation,digest,response) values (${operation},${digest},${serializeResource(
            response
          )})`;
        return parseResource(serializeResource(response));
      });
    } catch (e: any) {
      if (e === previewDone) return {
        resourceType:"OperationOutcome",
        issue:[{severity:"information",code:"informational",diagnostics:"Transition validated"}],
      };
      if (!["40001", "40P01", "23505"].includes(e.errno) || attempt >= 3)
        throw e;
    }
  }
}
