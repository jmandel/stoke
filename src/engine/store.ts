import { isIdentityScope } from "../community/account";
import { resolveTerminology, type ResolvedTerminology } from "./search/terminology";
import { idWindow, idTotal, type IdScan } from "./search/id-scan";
import { acceptsFormat, acceptsJson, issueCode, parseHandlingPreference, prefersR4Filter, requestsFhirJson, withFormat, type HandlingPreference } from "./wire/http";
import { excerptUrl, snippet } from "../searchExcerpt";
import { restrictedResult } from "../spaceAdmin";
import { batchReads } from "./search/batch";
import { visibleCallRevision } from "./access/calls";
import { scheduleBatch, scheduleHistory, scheduleSearch, textSearch } from "./search/admission";
import { SearchWindows } from "./search/windows";
import type { Hit } from "./search/hits";
import { PackedHits, HitScanner } from "./search/hits";
import type { Facet } from "./workbench";
import { workbenchPlan, orderUnion, facets } from "./workbench";
import { parseCompartmentPath } from "./search/compartment";
import type { BinaryFiles } from "./blobs";
import { boundedBinary, boundedBodies, bundleBinaryBytes, withoutData } from "./blobs/budget";
import { pointer } from "./blobs/pointer";
import { hasAttachmentPointer, hydrateDocumentReferences, storeAttachmentBlobs } from "./blobs/attachments";
import { nativeNotModified, nativeResponse } from "./blobs/delivery";
import { capability } from "./capability";
import { insertTerms, projectRevision } from "./commit";
import { parseProjection, projection, projectResource, retainContained, type Projection } from "./search/projection";
import { cloneResource, parseRevision, serializeResource } from "./wire";
import type { SQL, TransactionSQL } from "bun";
import { headsAt, pinGraph, pinPage, pageReferences, type Edges } from "./search/includes";
import { instanceAddress } from "./wire/address";
import { localBasePrefix, type IncludeRule } from "./search/traversal";
import { Cursors, type CursorOwner, type Position } from "./search/cursors";
import { currentClient } from "../server/ingress";
import { isLoopbackIp } from "../server/rateLimit";
import { createHash, randomUUID } from "node:crypto";
import { extract } from "./metadata";
import { installGenerations, requireGeneration } from "./generations";
import { foldAndAnalyze } from "./generations/perf";
import { normalizeSearchParamsWithHandling, plan, SearchError, type BareReferenceGroup, type ChainHop, type SearchIndexes } from "./query";
export type Access = {
  managed?: string[];
  workspaceAdmin?:boolean;
  responseScopes?: string[];
  actor: string;
  epoch: string;
  scopes: string[];
  only?: string[];
  ownerTask?: string;
  issuesOnly?: boolean;
};

export function isKeyRestricted(access: Access): boolean {
  return access.only !== undefined || access.ownerTask !== undefined || access.issuesOnly === true;
}

const historicalChainWarning =
  "This search uses current versions of linked resources. Results may differ for links to older versions.";

// Check under caller RLS whether any visible forward-chain edge points to a
// visible target whose referenced historical version differs from its current
// live revision (renamed/updated or deleted). Hidden targets never trigger a warning.
async function hasHistoricalChainFallback(
  tx: TransactionSQL,
  hops: ChainHop[],
  basePrefix: string
) {
  if (!hops.length) return false;
  const baseLen = basePrefix.length + 1;
  const rows = await tx`
    select 1
    from jsonb_to_recordset(${JSON.stringify(hops)}::text::jsonb)
      as h(source text, code text, target text)
    cross join lateral (
      select split_part(local, '/_history/', 1) collate "C" as target_key,
             split_part(local, '/_history/', 2) as target_ver
      from (
        select case when ${basePrefix} <> '' and starts_with(value, ${basePrefix})
          then substring(value from ${baseLen}) else value end as local
        from (
          select value from term t
          where t.code = h.code
            and t.code not in ('_content','_text')
            and t.value like '%/!_history/%' escape '!'
            and octet_length(t.value) <= 512
            and t.key >= h.source || '/' and t.key < h.source || '0'
          union all
          select value from term t
          where t.code = h.code
            and t.code not in ('_content','_text')
            and t.value like '%/!_history/%' escape '!'
            and octet_length(t.value) > 512
            and t.key >= h.source || '/' and t.key < h.source || '0'
        ) raw
      ) stripped
      offset 0
    ) ref
    cross join lateral (
      select 1 from resource r
      where r.key = ref.target_key
        and r.kind = h.target
        and (r.deleted or ref.target_ver <> r.current_version::text)
      offset 0
    ) stale
    limit 1`;
  return rows.length > 0;
}

// FHIR R4 SHOULD: reject an untyped bare reference ID when it matches more than
// one live target resource across the parameter's declared target types under
// the viewer's RLS policy in this snapshot. Hidden or deleted targets never count.
async function rejectAmbiguousBareReferences(
  tx: TransactionSQL,
  groups: BareReferenceGroup[]
) {
  if (!groups.length) return;
  const [ambiguous] = await tx`
    select i.id
    from jsonb_to_recordset(${JSON.stringify(groups)}::text::jsonb)
      as g(targets text[], ids text[])
    cross join lateral unnest(g.ids) as i(id)
    cross join lateral (
      select count(*) as n
      from (
        select 1
        from unnest(g.targets) as t(kind)
        cross join lateral (
          select (t.kind || '/' || i.id) collate "C" as key offset 0
        ) k
        cross join lateral (
          select 1 from resource r
          where r.key = k.key and not r.deleted
          offset 0
        ) live
        limit 2
      ) found
    ) c
    where c.n > 1
    limit 1`;
  if (ambiguous)
    throw new SearchError(
      `Ambiguous reference ID "${ambiguous.id}" matches multiple visible resource types; specify Type/id or a :Type modifier`
    );
}

// composition-header.sql omits these fields and stores narrative separately.
function headerEligible(keep: Set<string>) {
  return !keep.has("section") && !keep.has("extension") && !keep.has("contained");
}
function assembleHeader(row: {body:string; narrative?: string}) {
  return row.narrative ? row.body.slice(0,-1) + ',"text":' + row.narrative + '}' : row.body;
}

// Internal HTTP encoding hints. Symbols cannot collide with FHIR properties.
const plainJson = Symbol("ordinary JSON projection");
const resourceScope = Symbol("resource scope");
type CapabilityFlags = Required<Omit<SearchIndexes, "base" | "now" | "terminology" | "collectTerminology">> & { pageHeaders: boolean };
type ReadSnapshot = [tx: TransactionSQL, grant: Access, stamp: string, visibility: string, indexes: CapabilityFlags];
const capabilityCache = new WeakMap<SQL, { stamp: string; capabilities: CapabilityFlags }>();
export function invalidateCapabilityCache(db: SQL) {
  capabilityCache.delete(db);
}
// The trusted host may supply a fixed grant for isolated fixtures. Resolve
// live grants within the same snapshot as the resources on every request.
export type AccessSource = Access | ((tx: TransactionSQL) => Promise<Access>);
// Opt-in measurements for the local capacity harness. Only fixed labels
// and elapsed times are emitted. No search strings, actors or resource IDs.
class SearchTiming {
  private last = performance.now();
  private phases: Record<string, number> = {};
  mark(name: string) {
    const now = performance.now();
    this.phases[name] = Math.round((now - this.last)*100)/100;
    this.last = now;
  }
  report(kind: string, params: URLSearchParams) {
    this.mark("serialize");
    const mode = params.has("_facet") ? "facet" : params.has("issue-discovery") ? "discovery" : params.has("_text") ? "text" :
      textSearch(params) ? "substring" : params.has("_sort") ? "ordered" : "other";
    console.error(JSON.stringify({searchTiming:kind, mode, ...this.phases}));
  }
}
export function scopedRead<T>(
  db: SQL,
  source: AccessSource,
  run: (...snapshot: ReadSnapshot) => Promise<T>,
  timing?: SearchTiming
) {
  return db.begin("isolation level repeatable read read only", async (tx) => {
    timing?.mark("begin");
    const stamp = await requireGeneration(tx);
    const resolved = typeof source === "function" ? await source(tx) : source;
    // Authority and private identity facts require their own handlers. Never
    // forward this scope, including on older standalone installations
    // without the dedicated login policies. Leave caller objects intact.
    const access = resolved.scopes.includes("authority") || resolved.scopes.some(isIdentityScope)
      ? { ...resolved, scopes: resolved.scopes.filter(scope => scope !== "authority" && !isIdentityScope(scope)) }
      : resolved;
    // Resolve authority before dropping privileges. Install all reader
    // settings in one round trip and finish it before touching any content.
    // Cache pg_catalog capability probes per pool keyed by index_state.stamp.
    const cached = capabilityCache.get(db);
    if (cached && cached.stamp === stamp) {
      const [state] = await tx`select
        set_config('role','engine_reader',true) as reader_role,
        set_config('jit','off',true) as jit,
        set_config('cursor_tuple_fraction','1',true) as tuple_fraction,
        set_config('TimeZone','UTC',true) as zone,
        set_config('engine.access',${JSON.stringify(access)},true) as grant_json,
        pg_current_snapshot()::text as visibility`;
      timing?.mark("grant");
      return run(tx, access, stamp, state.visibility, cached.capabilities);
    }
    const [state] = await tx`select
      set_config('role','engine_reader',true) as reader_role,
      set_config('jit','off',true) as jit,
      set_config('cursor_tuple_fraction','1',true) as tuple_fraction,
      set_config('TimeZone','UTC',true) as zone,
      set_config('engine.access',${JSON.stringify(access)},true) as grant_json,
      -- Older databases and the reference scan use the term join.
      to_regclass('public.discovery_typed_title_folded') is not null as folded_strings,
      to_regprocedure('public.text_hits(text,text,boolean,text)') is not null as dated_text,
      to_regclass('public.text_listing_months') is not null and
        to_regprocedure('public.text_hits(text,text,boolean,text,text[],text[],date[])') is not null as text_months,
      to_regprocedure('public.text_hits(text,text,boolean,text,text[],text[])') is not null as text_references,
      to_regclass('public.composition_title_trgm') is not null as page_titles,
      exists(select from pg_attribute where attrelid=to_regclass('public.composition_listing')
        and attname='author_refs' and not attisdropped) as page_references,
      to_regclass('public.composition_header') is not null as page_headers,
      exists(select from pg_attribute where attrelid=to_regclass('public.task_listing')
        and attname='spaces' and not attisdropped) as task_spaces,
      exists(select from pg_attribute where attrelid=to_regclass('public.task_listing')
        and attname='updated_at' and not attisdropped) as task_updated,
      to_regclass('public.task_text_terms') is not null as task_text,
      to_regprocedure('public.task_text_tag(text,text,text)') is not null as task_text_tags,
      to_regclass('public.task_open_summary') is not null as task_text_orders,
      to_regclass('public.task_open_priority') is not null as task_orders,
      to_regclass('public.communication_link') is not null as communication_links,
      to_regclass('public.reference_edge') is not null as reference_edges,
      pg_current_snapshot()::text as visibility`;
    const capabilities: CapabilityFlags = {
      foldedStrings: state.folded_strings,
      datedText: state.dated_text,
      textMonths: state.text_months,
      taskText: state.task_text,
      taskTextTags: state.task_text_tags,
      textReferences: state.text_references,
      indexedPageTitles: state.page_titles,
      pageReferences: state.page_references,
      pageHeaders: state.page_headers,
      taskOrders: state.task_orders,
      taskTextOrders: state.task_text_orders,
      taskSpaces: state.task_spaces,
      taskUpdated: state.task_updated,
      referenceEdges: state.reference_edges,
      communicationLinks: state.communication_links,
    };
    capabilityCache.set(db, { stamp, capabilities });
    timing?.mark("grant");
    return run(tx, access, stamp, state.visibility, capabilities);
  });
}

type HistoryPosition = {
  total: number;
  visibility: string;
  since: string | null;
};
type Snapshot = {
  history?: HistoryPosition;
  idScan?: IdScan;
  hits: Hit[] | PackedHits;
  auth: string;
  kind: string;
  includes: IncludeRule[];
  count: number;
  included: Map<string, number>;
  edges?: Edges;
  includeVisibility?: string;
  elements?: Projection;
  facets?: Facet[];
  excerpt?: string;
  warnings?: string[];
  containedType?: "container" | "contained";
  filterExtension?: ReturnType<typeof plan>["filterExtension"];
};
function checkFilterProfile(portable: boolean, feature: Snapshot["filterExtension"]) {
  if (portable && feature)
    throw new SearchError("Unsupported _filter extension under filter-profile=r4: " + feature);
}
export async function initialize(db: SQL) {
  await db
    .unsafe(await Bun.file(import.meta.dir + "/schema.sql").text())
    .simple();
  await installGenerations(db);
}
// Trusted fixture loader, never exposed on the HTTP interface.
export async function seed(
  db: SQL,
  items:
    | Iterable<{ scope: string; resource: any }>
    | AsyncIterable<{ scope: string; resource: any }>,
  batchSize = 256
) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1024)
    throw Error("Invalid seed batch size");
  await db.begin(async (tx) => {
    await requireGeneration(tx, true);
    const now = new Date().toISOString();
    const heads: {
      key: string;
      kind: string;
      scope: string;
      current_version: number;
    }[] = [];
    const batch: ReturnType<typeof projectRevision>[] = [];
    let bytes = 0;
    let total = 0;
    const [hasBlobTable] = await tx`select to_regclass('public.attachment_blob') is not null as present`;
    const useBlobs = Boolean(hasBlobTable?.present);
    async function flush() {
      if (!batch.length) return;
      total += batch.length;
      await tx`insert into resource ${tx(heads)}`;
      if (useBlobs) {
        const blobs = batch.flatMap((b) => b.blobs);
        if (blobs.length) await storeAttachmentBlobs(tx, blobs);
      }
      await tx`insert into revision ${tx(
        batch.map((b) => (useBlobs && b.blobs.length ? { ...b.revision, body: b.storedBody } : b.revision))
      )}`;
      await insertTerms(
        tx,
        batch.flatMap((b) => b.rows)
      );
      heads.length = batch.length = bytes = 0;
    }
    for await (const { scope, resource } of items) {
      const projected = projectRevision(
        { ...resource, meta: { lastUpdated: now, ...resource.meta } },
        1,
        scope
      );
      const { key, body } = projected.revision;
      heads.push({
        key,
        kind: resource.resourceType,
        scope,
        current_version: 1,
      });
      batch.push(projected);
      bytes += Buffer.byteLength(body);
      if (batch.length >= batchSize || bytes >= 4 * 1024 * 1024) await flush();
    }
    await flush();
    if (total >= 64) await foldAndAnalyze(tx);
  });
}
// Charge result sets to the person, or to the network address of an anonymous
// visitor. Internal reads have neither and are bounded only by the shared pool.
function cursorOwner(grant: Access): CursorOwner | undefined {
  if (grant.actor !== "anonymous" && grant.actor !== "public") return { id: "person:" + grant.actor, public: false };
  const client = currentClient();
  if (!client || (isLoopbackIp(client.ip) && !client.forwarded)) return undefined;
  return { id: "address:" + (client.ip ?? "unknown"), public: true };
}
export class Engine {
  private scanner = new HitScanner();
  private windows = new SearchWindows();
  private scans = new SearchWindows<Hit[] | PackedHits>();
  private cursors = new Cursors<Snapshot>(
    (s) =>
      (s.hits instanceof PackedHits
        ? Math.ceil(s.hits.bytes / 128)
        : s.hits.length) +
      Math.ceil((s.idScan?.visibility.length ?? 0)/128) +
      s.included.size +
      Math.ceil((s.includeVisibility?.length ?? 0) / 128) +
      (s.edges?.count ?? 0) +
      Math.ceil((s.excerpt?.length ?? 0) / 64) +
      (s.facets?.length ?? 0)
  );
  constructor(
    private db: SQL,
    readonly base: string,
    private files?: BinaryFiles,
    private includeMode: "indexed" | "extract" = "indexed",
    private hitMode: "packed" | "array" = "packed",
    private now: () => Date = () => new Date()
  ) {}
  private async hydrate(r: any) {
    if (!pointer(r)) return r;
    if (!this.files) throw new SearchError("Binary storage unavailable", 503);
    return this.files.hydrate(r);
  }
  private async hydrateEntries(entries: { fullUrl?: string; resource?: any }[]) {
    // Only hydrate keys selected under row security. Never follow an
    // untrusted nested Bundle or a contained resource to the object store.
    // Stop adding file contents once they fill the page's budget (see blobs/budget.ts).
    let bytes = 0;
    for (const entry of entries) {
      const r = entry.resource;
      if (entry.fullUrl?.includes("#") || r?.resourceType !== "Binary") continue;
      const size = typeof r.data === "string" ? r.data.length : pointer(r) && this.files ? Math.ceil(((await this.files.sizeOf(r)) * 4) / 3) : 0;
      if (size && bytes + size > bundleBinaryBytes) entry.resource = withoutData(r);
      else {
        bytes += size;
        entry.resource = await this.hydrate(r);
      }
    }
  }
  private next(
    snapshot: Snapshot,
    position: Position,
    grant: Access
  ) {
    return (
      (snapshot.kind === "Resource" ? this.base : this.base + "/" + snapshot.kind) +
      "?_cursor=" +
      this.cursors.issue(snapshot, position, cursorOwner(grant))
    );
  }
  private fingerprint(access: Access, stamp: string) {
    return createHash("sha256")
      .update(JSON.stringify([stamp, access]))
      .digest("hex");
  }
  async history(access: AccessSource, path: string, format?: string) {
    const url = new URL(path, this.base + "/");
    const kind = url.pathname.slice(new URL(this.base).pathname.length + 1);
    const parts =
      /^(?:([A-Z][A-Za-z]+)(?:\/([A-Za-z0-9.-]{1,64}))?\/)?_history$/.exec(
        kind
      );
    if (!parts) throw new SearchError("Unknown history", 404);
    const [, type, id] = parts;
    const params = url.searchParams;
    const page = await scopedRead(this.db, access, async (tx, grant, stamp) => {
      const auth = this.fingerprint(grant, stamp);
      const page = this.cursors.resume(params, kind, auth);
      let snapshot = page?.snapshot;
      const offset = page?.offset ?? 0;
      const key = id ? type + "/" + id : null;
      // Both key columns use C collation. The half-open interval covers
      // exactly one resource type, even for names sharing a prefix.
      const range = (since: string | null) => {
        const target = key ? tx`key=${key}` : type
          ? tx`key>=${type + "/"} and key<${type + "0"}`
          : tx`true`;
        const bounded = since === null ? target : tx`${target} and recorded>=${since}::timestamptz`;
        if (type && type !== "Appointment") return bounded;
        return tx`${bounded} and ${visibleCallRevision(tx, grant.scopes)}`;
      };
      // A generic timestamp plan estimates one third of all revisions.
      // Polls typically cover seconds. Let PostgreSQL see the actual bound.
      await tx`set local plan_cache_mode=force_custom_plan`;
      if (!snapshot) {
        const since = params.get("_since"),
          limit = params.get("_count") ?? "100";
        const validSince = (s: string) => {
          if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(s)) {
            return false;
          }
          const d = new Date(s.slice(0, 10) + "T00:00:00Z");
          return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s.slice(0, 10);
        };
        if (
          [...params.keys()].some(
            (k) =>
              !["_since", "_count"].includes(k) || params.getAll(k).length > 1
          ) ||
          !/^[1-9]\d{0,3}$/.test(limit) ||
          Number(limit) > 1000 ||
          (since !== null && !validSince(since))
        )
          throw new SearchError("Unsupported history controls");
        // Revisions are append-only. Save the visibility boundary of the
        // first read, including transactions still open at that instant.
        // A timestamp or a maximum sequence alone cannot exclude late commits.
        const [boundary] =
          await tx`select pg_current_snapshot()::text as visibility,
          count(*)::int as total from revision where ${range(since)}`;
        if (
          key &&
          !boundary.total &&
          !(await tx`select from resource where key=${key}`).length
        )
          throw new SearchError("Unavailable", 404);
        snapshot = {
          auth,
          kind,
          hits: [],
          count: Number(limit),
          history: {
            total: boundary.total,
            visibility: boundary.visibility,
            since,
          },
          includes: [],
          included: new Map(),
        };
      }
      const { count, history } = snapshot;
      if (!history) throw new SearchError("History expired", 410);
      const { total, visibility, since } = history;
      const after = page?.after;
      const rows =
        await tx`select key,version,${!type || type === "Binary"
          ? boundedBodies(tx, tx`recorded desc,key desc,version desc`)
          : tx`v.body`},recorded,recorded::text as at from (
          select key,version,body,recorded from revision
          where ${range(since)}
            and (recorded,key,version)<(${after?.at ?? "infinity"}::timestamptz,${
            after?.key ?? ""
          }::text collate "C",${after?.version ?? 0}::integer)
            and pg_visible_in_snapshot(written_by,${visibility}::pg_snapshot)
          order by recorded desc,key desc,version desc limit ${count}) v
        order by recorded desc,key desc,version desc`;
      if (rows.length !== Math.min(count, total - offset))
        throw new SearchError("History expired", 410);
      const link = [{ relation: "self", url: withFormat(url.href, format) }];
      if (offset + count < total) {
        const { at, key, version } = rows.at(-1);
        // A fresh token lets long scans advance. Earlier tokens remain
        // repeatable until their own deadlines.
        link.push({
          relation: "next",
          url: withFormat(this.next(snapshot, { offset: offset + count, after: { at, key, version } }, grant), format),
        });
      }
      const parsedEntries = rows.map((v: any) => ({
        fullUrl: this.base + "/" + v.key,
        ...(v.body !== null ? { resource: boundedBinary(v) ?? parseRevision(v.body) } : {}),
        request: { method: v.body === null ? "DELETE" : "PUT", url: v.key },
        response: {
          status:
            v.body === null
              ? "204 No Content"
              : v.version === 1
              ? "201 Created"
              : "200 OK",
          location: v.key + "/_history/" + v.version,
          etag: 'W/"' + v.version + '"',
          lastModified: v.recorded.toISOString(),
        },
      }));
      const docRefIndices: number[] = [];
      for (let i = 0; i < rows.length; i++) {
        if (hasAttachmentPointer(rows[i].body)) docRefIndices.push(i);
      }
      if (docRefIndices.length) {
        const hydrated = await hydrateDocumentReferences(
          tx,
          docRefIndices.map((i) => parsedEntries[i].resource)
        );
        for (let j = 0; j < docRefIndices.length; j++) {
          parsedEntries[docRefIndices[j]].resource = hydrated[j];
        }
      }
      return {
        resourceType: "Bundle",
        type: "history",
        total,
        link,
        entry: parsedEntries,
      };
    });
    await this.hydrateEntries(page.entry);
    return page;
  }
  private async readRaw(access: AccessSource, path: string) {
    return scopedRead(this.db, access, (tx, grant, _stamp, _visibility, indexes) =>
      this.readInTx(tx, path, indexes.pageHeaders, grant.scopes)
    );
  }
  async read(access: AccessSource, path: string) {
    if (path.endsWith("/_history")) return this.history(access, path);
    return this.hydrate(await this.readRaw(access, path));
  }
  /**
   * Verbatim single-resource read bypassing JSON.parse + JSON.stringify for unprojected
   * non-Binary, non-DocumentReference instances. Preserves exact W/"<version>" ETag and RLS.
   */
  async readVerbatim(access: AccessSource, path: string): Promise<{ body: string; version: number } | undefined> {
    if (path.includes("?")) return undefined;
    const parts = instanceAddress.exec(path);
    if (!parts) return undefined;
    const [, key, version] = parts;
    const type = key.split("/")[0];
    if (type === "Binary" || type === "DocumentReference") return undefined;
    return scopedRead(this.db, access, async (tx, grant) => {
      const [row] = await tx`select v.body, v.version from revision v join resource r using(key)
        where v.key=${key} and v.version=coalesce(${version ?? null}::int, r.current_version)
          and (v.version=r.current_version or ${visibleCallRevision(tx, grant.scopes)})`;
      if (!row) throw new SearchError("Unavailable", 404);
      if (row.body === null) throw new SearchError("Deleted", 410);
      return { body: row.body as string, version: Number(row.version) };
    });
  }
  private async readInTx(tx: TransactionSQL, path: string, pageHeaders: boolean, scopes: string[]) {
    const split = path.indexOf("?");
    const route = split < 0 ? path : path.slice(0, split);
    const parts = instanceAddress.exec(route);
    if (!parts) throw new SearchError("Unknown path", 404);
    const [, key, version] = parts;
    const type = key.split("/")[0];
    const spec = split < 0 ? undefined : parseProjection(new URLSearchParams(path.slice(split + 1)), type);
    if (spec && type === "Composition" && pageHeaders) {
      const keep = projection(spec)(type)!;
      if (headerEligible(keep)) {
        const [row] = await tx`select h.body,case when ${keep.has("text")} then h.narrative end as narrative
          from composition_header h join resource r using(key)
          where h.key=${key} and h.version=coalesce(${version ?? null}::int,r.current_version)`;
        if (row?.body) {
          const body = parseRevision(assembleHeader(row));
          if (!projectResource(body, keep, spec, true)) return body;
        }
        // An older revision or a local reference requires the full body.
      }
    }
    const [row] =
      await tx`select v.body,r.scope from revision v join resource r using(key)
      where v.key=${key} and v.version=coalesce(${
        version ?? null
      }::int,r.current_version)
        and (v.version=r.current_version or ${visibleCallRevision(tx, scopes)})`;
    if (!row) throw new SearchError("Unavailable", 404);
    if (row.body === null) throw new SearchError("Deleted", 410);
    let body = parseRevision(row.body);
    if (type === "Binary") Object.defineProperty(body, resourceScope, { value: row.scope, enumerable: false });
    if (spec) projectResource(body, projection(spec)(body.resourceType)!, spec);
    if (type === "DocumentReference" && hasAttachmentPointer(row.body)) {
      [body] = await hydrateDocumentReferences(tx, [body]);
    }
    return body;
  }
  async search(access: AccessSource, path: string) {
    return this.searchPage(access, path, false);
  }

  private async searchPage(access: AccessSource, path: string, wire: boolean, options: {
    timing?: SearchTiming;
    snapshotArgs?: ReadSnapshot;
    format?: string;
    now?: Date;
    handling?: HandlingPreference["mode"];
    portable?: boolean;
  } = {}) {
    const { timing, snapshotArgs, format, now = this.now(), handling = "strict", portable = false } = options;
    const url = new URL(path, this.base + "/");
    const root = new URL(this.base).pathname.replace(/\/$/, "");
    const route = url.pathname === root ? "" : url.pathname.slice(root.length + 1);
    if (route === "Resource") throw new SearchError("Unsupported resource type");
    const compartment = parseCompartmentPath(route);
    const kind = compartment ? (compartment.member === "*" ? "Resource" : compartment.member)
      : route || "Resource";
    const cursorKind = compartment ? route : kind;
    const params = url.searchParams;
    const run = async (...[tx, grant, stamp, visibility, indexes]: ReadSnapshot) => {
      const auth = this.fingerprint(grant, stamp);
      const saved = this.cursors.resume(params, cursorKind, auth);
      let effectiveParams = params;
      let selfHref = url.href;
      let ignoredParams: string[] = [];
      if (!saved && kind !== "Task/$or") {
        const normalized = normalizeSearchParamsWithHandling(kind, params, handling === "lenient");
        effectiveParams = normalized.params;
        ignoredParams = normalized.ignored;
        if (effectiveParams !== params) {
          const selfUrl = new URL(url.href);
          selfUrl.search = effectiveParams.toString();
          selfHref = selfUrl.href;
        }
      }
      let snapshot: Snapshot;
      let pageTotal: number | undefined;
      let offset = 0;
      if (saved) {
        ({ snapshot, offset } = saved);
        checkFilterProfile(portable, snapshot.filterExtension);
      } else {
        const compileQuery = (terminology?: ResolvedTerminology) => {
          const planIndexes = { ...indexes, base: this.base, now, compartment, terminology, collectTerminology: !terminology };
          const work =
            kind === "Task/$or" || (kind === "Task" && effectiveParams.has("_facet"))
              ? workbenchPlan(effectiveParams, kind === "Task/$or", !isKeyRestricted(grant), planIndexes)
              : undefined;
          const query = work?.query ?? plan(kind, effectiveParams, undefined, !compartment && !isKeyRestricted(grant), planIndexes);
          checkFilterProfile(portable, query.filterExtension);
          return { work, query };
        };
        let { work, query } = compileQuery();
        if (query.terminology.valueSets.length || query.terminology.subsumptions.length) {
          const terminology = await resolveTerminology(tx, query.terminology);
          ({ work, query } = compileQuery(terminology));
        }
        timing?.mark("plan");
        if (query.bareReferences.length)
          await rejectAmbiguousBareReferences(tx, query.bareReferences);
        // Forward-only edges can be recovered per page from the pinned revisions.
        // Only reverse and iterative traversals need a snapshot-wide graph.
        const graph = query.includes.some(r => r.reverse || r.iterate);
        offset = query.offset;
        const basePrefix = localBasePrefix(this.base) ?? "";
        const breakdown = work?.facetSource
          ? await facets(tx, work.facetSource, work.fields, basePrefix)
          : undefined;
        if (query.countKeys) {
          const { total, extensions } = breakdown ?? {
            total: (
              await tx.unsafe(
                query.groupedTotal ?? `select count(*)::text as total from (${query.countKeys}) matches`,
                query.values
              )
            )[0].total,
            extensions: [],
          };
          timing?.mark("match");
          if (Number(total) > 2147483647)
            throw new SearchError("Total exceeds FHIR integer range", 422);
          return {
            resourceType: "Bundle",
            type: "searchset",
            total: Number(total),
            ...(extensions.length ? { meta: { extension: extensions } } : {}),
            link: [{ relation: "self", url: withFormat(selfHref, format) }],
            entry: [],
          };
        }
        if (query.idOrder && this.hitMode === "packed" && kind !== "Task/$or") {
          snapshot = {
            hits: [], auth, kind, count: query.count, elements: query.elements,
            includes: [], included: new Map(),
            idScan: {
              visibility, descending: query.idOrder === "desc",
              total: effectiveParams.get("_total") === "none" ? undefined : breakdown?.total,
            },
          };
        } else if (query.bounded) {
          const hits = await this.windows.get(visibility, stamp, grant, query, async () => {
            const first: Hit[] = query.leading ? await tx.unsafe(query.leading, query.values) : [];
            if (query.leading) timing?.mark(first.length === query.count ? "prefixHit" : "prefixMiss");
            return first.length === query.count ? first : await tx.unsafe<Hit[]>(query.sql, query.values);
          });
          if (query.pageTotal) {
            // The workbench requests a fresh window on every navigation. The
            // window count and rows share one snapshot, even past the end.
            pageTotal = Number(hits[0]?.total ?? 0);
            if (!hits.length && query.overflowCount) {
              const [row] = await tx.unsafe(query.overflowCount, query.values);
              pageTotal = Number(row.total);
            }
            if (pageTotal > 2147483647) throw new SearchError("Total exceeds FHIR integer range", 422);
          }
          // Both bounded plans already applied OFFSET in PostgreSQL.
          offset = 0;
          snapshot = { hits, auth, kind: cursorKind, count: query.count, elements: query.elements, included: new Map(), includes: query.includes };
        } else if (
          this.hitMode === "packed" &&
          !work?.sort &&
          !graph
        ) {
          snapshot = {
            // The ordered identities are immutable. Each reader retains its
            // own grant fingerprint, projections and continuation tokens.
            hits: await this.scans.get(visibility, stamp, grant, query,
              () => this.scanner.scan(tx, query.sql, query.values, {
                probe: !textSearch(effectiveParams) && !effectiveParams.has("_filter"), batch: !!snapshotArgs,
              })),
            auth,
            kind: cursorKind,
            count: query.count,
            elements: query.elements,
            included: new Map(),
            includes: query.includes,
          };
        } else {
          const hits: Hit[] = await tx.unsafe(
            query.sql + " limit 100001",
            query.values
          );
          if (hits.length > 100000)
            throw new SearchError("Search exceeds snapshot budget", 422);
          if (work?.sort && query.count) await orderUnion(tx, hits, work.sort);
          snapshot = {
            included: new Map(),
            hits,
            kind: cursorKind,
            auth,
            count: query.count,
            elements: query.elements,
            includes: query.includes,
          };
        }
        snapshot.filterExtension = query.filterExtension;
        snapshot.containedType = query.containedType;
        // The continuation carries no original parameters. Pin the excerpt
        // query alongside the projection and selected resource versions.
        if (effectiveParams.has("_stoke-excerpt"))
          snapshot.excerpt = effectiveParams.get("_text") ?? effectiveParams.get("issue-discovery") ?? undefined;
        if (breakdown) snapshot.facets = breakdown.extensions;
        if (wire && ignoredParams.length)
          snapshot.warnings = ["Ignored unsupported search parameter(s): " + ignoredParams.join(", ")];
        if (wire && query.count && query.chainHops.length && await hasHistoricalChainFallback(tx, query.chainHops, basePrefix)) {
          (snapshot.warnings ??= []).push(historicalChainWarning);
        }
        if (query.includes.length && query.count && snapshot.hits.length) {
          if (graph) {
            snapshot.edges = await pinGraph(tx, snapshot.hits.slice(0, snapshot.hits.length),
              query.includes, snapshot.included, query.budget, basePrefix);
          } else {
            // The encrypted continuation carries only a cursor ID and offset.
            // Keep the first snapshot's visibility boundary with its hit IDs.
            snapshot.includeVisibility = visibility;
          }
        }
      }
      const { hits, count, includes } = snapshot;
      const scan = snapshot.idScan;
      const page = scan ? await idWindow(tx, kind, scan, visibility, count, offset, saved?.lastKey) : undefined;
      if (scan && page && !saved && scan.total === undefined && effectiveParams.get("_total") !== "none") {
        scan.total = page.more || (offset && !page.rows.length)
          ? await idTotal(tx, kind) : offset + page.rows.length;
      }
      timing?.mark("match");
      const window = page?.rows ?? hits.slice(offset, offset + count);
      const isContained = snapshot.containedType === "contained";
      let edges = snapshot.edges;
      let heads = snapshot.included;
      const boundary = snapshot.includeVisibility;
      const basePrefix = localBasePrefix(this.base) ?? "";
      if (window.length && boundary === visibility && !isContained) {
        heads = new Map();
        edges = await pinPage(tx, window, includes, heads, this.includeMode, basePrefix);
      }
      const excerpt = snapshot.excerpt;
      const wantedRows = isContained
        ? [...new Map(window.map((h) => [h.key + "\0" + h.version, { key: h.key, version: h.version }])).values()]
        : window.map(({ key, version }) => ({ key, version }));
      const wanted = JSON.stringify(wantedRows);
      const select = snapshot.elements && projection(snapshot.elements);
      const header = kind === "Composition" && select?.(kind);
      // composition-header.sql omits section, extension and contained.
      // Include extraction may need the full revision even for a small projection.
      const useHeaders = !snapshot.containedType && indexes.pageHeaders && header && headerEligible(header) && (!includes.length || edges);
      const needText = !!excerpt || !!(header && header.has("text"));
      // Communicate visibility on the search entry in the same snapshot as
      // the matched Group. Never accept a resource's claim about its scope.
      const checkRestricted = kind === "Group" || kind === "Questionnaire" || kind === "Resource" || snapshot.containedType === "container";
      // Only these pages can hold files. Leave the others' plans as they were.
      const bodies = (keys: { key: string }[]) =>
        keys.some((k) => k.key.startsWith("Binary/")) ? boundedBodies(tx, tx`v.key,v.version`) : tx`v.body`;
      const rows = !window.length ? [] : checkRestricted
        ? await tx`select v.key,${bodies(window)},v.scope<>'public' as restricted from jsonb_to_recordset(${wanted}::text::jsonb) p(key text,version integer)
          join revision v using(key,version)`
        : useHeaders
        ? await tx`select v.key,v.body,case when ${needText} then v.narrative end as narrative
          from jsonb_to_recordset(${wanted}::text::jsonb) p(key text,version integer)
          join composition_header v using(key,version)`
        : await tx`select v.key,${bodies(window)} from jsonb_to_recordset(${wanted}::text::jsonb) p(key text,version integer)
          join revision v using(key,version)`;
      const cut = new Map<string, any>();
      for (const row of rows) {
        const binary = boundedBinary(row);
        if (binary) cut.set(row.key, binary);
      }
      const restricted = checkRestricted
        ? new Set(rows.filter((r:any) => r.restricted && (r.key.startsWith("Group/") || r.key.startsWith("Questionnaire/"))).map((r:any)=>r.key))
        : undefined;
      const byKey = new Map<string, string>(
        // Both fragments are original JSON values from the same revision.
        rows.map((r: any) => [r.key, assembleHeader(r)])
      );
      // Continuations can be pinned to earlier revisions. Fetch only misses in
      // this authorized snapshot, without a speculative join to every full body.
      if (useHeaders && byKey.size < window.length) {
        const missing = window.filter(hit => !byKey.has(hit.key));
        const versions = await tx`select v.key,v.body from
          jsonb_to_recordset(${JSON.stringify(missing)}::text::jsonb) p(key text,version integer)
          join revision v using(key,version)`;
        for (const v of versions) byKey.set(v.key, v.body);
      }
      // On the wire, whole stored resources can be emitted verbatim. Keep
      // ordinary objects for projection, reference extraction and hydration.
      const verbatim = wire && !snapshot.elements && (!includes.length || !!edges) && kind !== "Binary" && !isContained;
      // _elements only removes fields and adds a fixed tag. Without includes,
      // binary hydration or facets, all user numbers come from these bodies.
      const encoding = wire && snapshot.elements && !includes.length && kind !== "Binary" && !snapshot.facets?.length
        ? { exactNumbers: false } : undefined;
      const parsedParents = isContained ? new Map<string, any>() : undefined;
      const entry: { fullUrl: string; resource: any; search: { mode: string; extension?: any[] } }[] = window.map((hit) => {
        const { key } = hit;
        const body = byKey.get(key);
        if (!body) throw new SearchError("Search expired", 410);
        if (hit.contained != null) {
          let parent = parsedParents!.get(key);
          if (!parent) {
            parent = parseRevision(body, encoding);
            parsedParents!.set(key, parent);
          }
          const found = Array.isArray(parent.contained) ? parent.contained[hit.contained] : undefined;
          if (!found || found.resourceType !== kind || (hit.childId && found.id !== hit.childId))
            throw new SearchError("Search expired", 410);
          return {
            fullUrl: this.base + "/" + key + "#" + (hit.childId ?? found.id),
            resource: snapshot.elements ? cloneResource(found) : found,
            search: { mode: "match" },
          };
        }
        const resource = verbatim && !key.startsWith("Binary/") && !hasAttachmentPointer(body) ? body : cut.get(key) ?? parseRevision(body, encoding);
        const extension: {url: string; valueBoolean?: boolean; valueString?: string}[] = [];
        if (restricted?.has(key)) extension.push({url: restrictedResult, valueBoolean:true});
        // Use only authorized matches at the selected revision, before _elements
        // removes the full source. Never change a narrative or an included row.
        if (excerpt) {
          const valueString = kind === "Task"
            ? snippet(resource.note?.[0]?.text, resource.description ?? "", excerpt)
            : snippet(resource.text?.div, resource.title ?? "", excerpt);
          if (valueString) extension.push({url: excerptUrl, valueString});
        }
        return {
          fullUrl: this.base + "/" + key,
          resource,
          search: extension.length ? { mode: "match", extension } : { mode: "match" },
        };
      });
      if (includes.length && entry.length) {
        const refs = edges
          ? pageReferences(edges, heads, window)
          : new Set<string>();
        const standaloneKeys = isContained
          ? new Set(window.filter((h) => h.contained == null).map((h) => h.key))
          : byKey;
        if (!edges) {
          for (const { resource } of entry)
            for (const t of extract(resource)) {
              const ref = basePrefix && t.value.startsWith(basePrefix)
                ? t.value.slice(basePrefix.length) : t.value;
              if (!standaloneKeys.has(ref) && includes.some(rule => rule.code === t.code &&
                  (!rule.target || ref.startsWith(rule.target + "/"))))
                refs.add(ref);
            }
        }
        if (refs.size) {
          if (boundary && (boundary !== visibility || !edges))
            heads = await headsAt(tx, refs, boundary);
          // A versioned reference is an instruction to fetch that revision.
          // Never silently substitute the current state for historical evidence.
          const keys: { key: string; version: number; i: number }[] = [];
          const seen = new Set(
            window.filter((h) => h.contained == null).map((h) => h.key + "/_history/" + h.version)
          );
          for (const ref of refs) {
            const head = heads.get(ref);
            if (head === undefined) continue;
            const [key, requested] = ref.split("/_history/");
            const version = requested === undefined ? head : Number(requested);
            const identity = key + "/_history/" + version;
            if (
              !Number.isSafeInteger(version) ||
              version < 1 ||
              version > head ||
              (requested !== undefined && identity !== ref) ||
              seen.has(identity)
            )
              continue;
            seen.add(identity);
            keys.push({ key, version, i: keys.length });
          }
          const included =
            await tx`select v.key,${bodies(keys)} from jsonb_to_recordset(${JSON.stringify(
              keys
            )}::text::jsonb) p(key text,version integer,i integer)
          join revision v using(key,version)
          where ${visibleCallRevision(tx, grant.scopes)} order by p.i`;
          for (const r of included) {
            if (!r.body) continue;
            entry.push({
              fullUrl: this.base + "/" + r.key,
              resource: verbatim && !r.key.startsWith("Binary/") && !hasAttachmentPointer(r.body) ? r.body : boundedBinary(r) ?? parseRevision(r.body),
              search: { mode: "include" },
            });
          }
        }
      }
      // Project after graph traversal. The client may omit the reference
      // that led to an include, including in an iterative expansion.
      if (select) {
        const headerContained: { key: string; version: number; resource: any; needed: Set<string> }[] = [];
        for (let i = 0; i < entry.length; i++) {
          const { resource: r, search } = entry[i];
          if (search.mode === "outcome") continue;
          const keep = select(r.resourceType, search.mode === "include");
          if (!keep) continue;
          const needed = projectResource(r, keep, snapshot.elements!, !!useHeaders && search.mode === "match");
          if (needed) headerContained.push({
            key: window[i].key,
            version: window[i].version,
            resource: r,
            needed,
          });
        }
        // composition_header omits contained. Load full revisions only for rows
        // whose retained fields reference a local #id (R4 ref-1).
        if (headerContained.length) {
          const refs = headerContained.map(({ key, version }) => ({ key, version }));
          const full = await tx`select v.key,v.body from
            jsonb_to_recordset(${JSON.stringify(refs)}::text::jsonb) p(key text,version integer)
            join revision v using(key,version)`;
          const bodies = new Map<string, string>(full.map((row: any) => [row.key, row.body]));
          for (const item of headerContained) {
            const body = bodies.get(item.key);
            if (!body) throw new SearchError("Search expired", 410);
            const parsed = parseRevision(body, encoding);
            if (Array.isArray(parsed.contained))
              retainContained(item.resource, parsed.contained, item.needed);
          }
        }
      }
      // Hydrate any deduplicated DocumentReference attachment blobs in one batched query
      // (after _elements/_summary projection so omitted content needs zero blob fetches).
      const docRefIdx: number[] = [];
      for (let i = 0; i < entry.length; i++) {
        const e = entry[i];
        if (!e.fullUrl?.includes("#") && typeof e.resource === "object" && e.resource?.resourceType === "DocumentReference") {
          docRefIdx.push(i);
        }
      }
      if (docRefIdx.length) {
        const hydrated = await hydrateDocumentReferences(
          tx,
          docRefIdx.map((i) => entry[i].resource)
        );
        for (let j = 0; j < docRefIdx.length; j++) {
          entry[docRefIdx[j]].resource = hydrated[j];
        }
      }
      if (wire && count && snapshot.warnings?.length) {
        for (const diagnostics of snapshot.warnings) {
          entry.push({
            fullUrl: "urn:uuid:" + randomUUID(),
            resource: {
              resourceType: "OperationOutcome",
              issue: [{ severity: "warning", code: "not-supported", diagnostics }],
            },
            search: { mode: "outcome" },
          });
        }
      }
      const total = scan ? scan.total :
        effectiveParams.get("_total") === "none" && effectiveParams.has("_maxresults")
          ? undefined : pageTotal ?? hits.length;
      const link = [{ relation: "self", url: withFormat(selfHref, format) }];
      if (count && (page?.more ?? (offset + count < hits.length)))
        link.push({
          relation: "next",
          url: withFormat(this.next(snapshot, {offset: offset + count, lastKey: page?.rows.at(-1)?.key}, grant), format),
        });
      return {
        resourceType: "Bundle",
        type: "searchset",
        ...(encoding && !encoding.exactNumbers ? { [plainJson]: true } : {}),
        ...(snapshot.facets?.length
          ? { meta: { extension: structuredClone(snapshot.facets) } }
          : {}),
        ...(total === undefined ? {} : { total }),
        link,
        entry,
      };
    };
    const page = snapshotArgs ? await run(...snapshotArgs) : await scopedRead(this.db, access, run, timing);
    await this.hydrateEntries(page.entry);
    timing?.mark("hydrate");
    return page;
  }
  private async batch(request: Request, access: AccessSource, handling: HandlingPreference["mode"], portable: boolean) {
    const entries = await batchReads(request);
    const now = this.now();
    return scheduleBatch(this.db, entries, request.signal, () =>
      scopedRead(this.db, access, async (...snapshot: ReadSnapshot) => {
        const results: string[] = [];
        for (const {path, search} of entries) {
          request.signal.throwIfAborted();
          try {
            const body = search
              ? serializeSearchPage(await this.searchPage(snapshot[1], path, true, {snapshotArgs: snapshot, now, handling, portable}))
              : serializeResource(await this.hydrate(await this.readInTx(snapshot[0], path, snapshot[4].pageHeaders, snapshot[1].scopes)));
            results.push(`{"response":{"status":"200 OK"},"resource":${body}}`);
          } catch (e) {
            // Only entry-local reader errors are recoverable. A failed grant
            // or database transaction fails the entire batch.
            if (!(e instanceof SearchError)) throw e;
            results.push(JSON.stringify({response:{status:String(e.status), outcome:{
              resourceType:"OperationOutcome", issue:[{severity:"error",code:issueCode(e.status),diagnostics:e.message}],
            }}}));
          }
        }
        return `{"resourceType":"Bundle","type":"batch-response","entry":[${results.join(",")}]}`;
      }));
  }
  async handle(request: Request, access: AccessSource) {
    const headers = {
      "content-type": "application/fhir+json",
      "cache-control": "private, no-store",
    };
    try {
      const url = new URL(request.url);
      const prefix = new URL(this.base).pathname + "/";
      const formats = url.searchParams.getAll("_format");
      if (formats.length > 1) throw new SearchError("Duplicate _format");
      if (formats.length === 1) {
        if (!acceptsFormat(formats[0]))
          throw new SearchError("Only FHIR JSON is supported", 406);
        url.searchParams.delete("_format");
      }
      const prefer = request.headers.get("prefer");
      const handling = parseHandlingPreference(prefer);
      const portable = prefersR4Filter(prefer);
      const applied = [handling.requested && "handling=" + handling.mode, portable && "filter-profile=r4"]
        .filter(Boolean).join(", ");
      const searchHeaders = applied ? { ...headers, "preference-applied": applied } : headers;
      if (request.method === "POST" && !url.search && (url.pathname === prefix || url.pathname === prefix.slice(0,-1))) {
        if (!formats.length && !acceptsJson(request.headers.get("accept")))
          throw new SearchError("Only FHIR JSON is supported", 406);
        const body = await this.batch(request, access, handling.mode, portable);
        if (!body) throw new SearchError("Search is busy. Please retry.", 503);
        return new Response(body, { headers: searchHeaders });
      }
      const baseNoSlash = prefix.slice(0, -1);
      const isBaseGet = request.method === "GET" && url.pathname === baseNoSlash;
      if (!isBaseGet && !url.pathname.startsWith(prefix))
        throw new SearchError("Unknown path", 404);
      let path = isBaseGet ? "" : url.pathname.slice(prefix.length);
      if (path === "Resource")
        throw new SearchError("Unsupported resource type");
      const binaryInstance = path.startsWith("Binary/") && instanceAddress.test(path);
      const compSearchPost = /^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}\/(?:[A-Z][A-Za-z]+|\*)\/_search$/.test(path);
      if (request.method === "POST" && (path === "_search" || /^[A-Z][A-Za-z]+\/_search$/.test(path) || compSearchPost)) {
        if (
          request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !==
          "application/x-www-form-urlencoded"
        )
          throw new SearchError("Expected form data", 415);
        for (const [k, v] of new URLSearchParams(await request.text())) {
          if (k === "_format") {
            if (formats.length) throw new SearchError("Duplicate _format");
            formats.push(v);
            if (!acceptsFormat(v))
              throw new SearchError("Only FHIR JSON is supported", 406);
          } else url.searchParams.append(k, v);
        }
        if (path === "_search") {
          path = "";
          url.pathname = baseNoSlash;
        } else if (compSearchPost) {
          path = path.slice(0, -"/_search".length);
          url.pathname = prefix + path;
        } else {
          path = path.split("/")[0];
          if (path === "Resource") throw new SearchError("Unsupported resource type");
          url.pathname = prefix + path;
        }
      } else if (
        request.method !== "GET" &&
        !(request.method === "HEAD" && binaryInstance)
      )
        throw new SearchError("Unsupported method", 405);
      if (!binaryInstance && !formats.length && !acceptsJson(request.headers.get("accept")))
        throw new SearchError("Only FHIR JSON is supported", 406);
      const history = path === "_history" || path.endsWith("/_history");
      const union = path === "Task/$or";
      const compartment = parseCompartmentPath(path);
      // Native Binary responses cannot carry a projected FHIR representation.
      const projectedBinary = binaryInstance && (url.searchParams.has("_elements") ||
        (url.searchParams.has("_summary") && url.searchParams.get("_summary") !== "false"));
      if (projectedBinary && !formats.length && !acceptsJson(request.headers.get("accept")))
        throw new SearchError("Projected Binary reads require FHIR JSON", 406);
      const format = formats[0];
      if (path !== "metadata" && !history && (compartment || union || !path.includes("/"))) {
        const timing = process.env.STOKE_ENGINE_SEARCH_TIMING === "1" ? new SearchTiming() : undefined;
        const scheduleKind = compartment || !path ? "Resource" : path;
        const page = await scheduleSearch(this.db, scheduleKind, url.searchParams, request.signal,
          () => {
            timing?.mark("queue");
            return this.searchPage(access, url.href, true, {timing, format, handling: handling.mode, portable});
          });
        if (!page) throw new SearchError("Search is busy. Please retry.", 503);
        const result = new Response(serializeSearchPage(page), { headers: union ? headers : searchHeaders });
        timing?.report(scheduleKind, url.searchParams);
        return result;
      }
      if (path === "metadata") await requireGeneration(this.db);
      if (
        binaryInstance &&
        !history &&
        !formats.length &&
        !projectedBinary &&
        !requestsFhirJson(request.headers.get("accept"))
      ) {
        const raw = await this.readRaw(access, path + url.search);
        if (raw.resourceType === "Binary") {
          const scope = (raw as any)[resourceScope] as string | undefined;
          const isPointer = Boolean(pointer(raw));
          if (isPointer && !this.files)
            throw new SearchError("Binary storage unavailable", 503);
          const notModified = nativeNotModified(request, raw, { scope });
          if (notModified) return notModified;
          const stream = isPointer ? await this.files!.openNative(raw) : undefined;
          const native = nativeResponse(request, raw, stream, { scope });
          if (native) return native;
        }
      }
      if (path !== "metadata" && !history && !binaryInstance && !url.search) {
        const verbatim = await this.readVerbatim(access, path);
        if (verbatim) {
          const response = new Response(
            request.method === "HEAD" ? null : verbatim.body,
            { headers }
          );
          if (verbatim.version) {
            response.headers.set("etag", 'W/"' + verbatim.version + '"');
          }
          return response;
        }
      }
      const body =
        path === "metadata"
          ? capability()
          : history
          ? await scheduleHistory(this.db, path, url.searchParams, request.signal, () => this.history(access, url.href, format))
          : await this.read(access, path + url.search);
      if (!body) throw new SearchError("Search is busy. Please retry.", 503);
      if (body.resourceType === "Binary" && !formats.length && !projectedBinary) {
        const scope = (body as any)[resourceScope] as string | undefined;
        const native = nativeResponse(request, body, undefined, { scope });
        if (native) return native;
      }
      const wire =
        history && !body.entry.length
          ? (({ entry: _, ...header }) => header)(body)
          : body;
      const response = new Response(
        request.method === "HEAD" ? null : serializeResource(wire),
        { headers }
      );
      if (body.meta?.versionId)
        response.headers.set("etag", 'W/"' + body.meta.versionId + '"');
      return response;
    } catch (e) {
      const status = e instanceof SearchError ? e.status : 500;
      return Response.json(
        {
          resourceType: "OperationOutcome",
          issue: [
            {
              severity: "error",
              code: issueCode(status),
              diagnostics:
                e instanceof SearchError ? e.message : "Storage error",
            },
          ],
        },
        { headers: status === 503 ? { ...headers, "retry-after": "2" } : headers, status }
      );
    }
  }
}

// Only searchPage can supply strings here. They are whole JSON objects
// from validated revision rows. All envelope values use JSON encoding.
function serializeSearchPage(page: {[plainJson]?:boolean;resourceType:string; entry:{fullUrl:string;resource:unknown;search:{mode:string}}[]}): string {
  if (!page.entry.length) {
    const {entry: _, ...header} = page;
    return page[plainJson] ? JSON.stringify(header) : serializeResource(header);
  }
  if (page[plainJson]) return JSON.stringify(page);
  // A mixed page can start with a hydrated Binary and continue with
  // verbatim revisions. The first entry cannot determine the page encoding.
  if (!page.entry.some(e => typeof e.resource === "string")) return serializeResource(page);
  const {entry, ...header} = page;
  const entries = entry.map(({fullUrl, resource, search}) => {
    const body = typeof resource === "string" ? resource : serializeResource(resource);
    return `{"fullUrl":${JSON.stringify(fullUrl)},"resource":${body},"search":${JSON.stringify(search)}}`;
  });
  return serializeResource(header).slice(0,-1) + ',"entry":[' + entries.join(",") + ']}';
}
