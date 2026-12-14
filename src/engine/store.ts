import type { Hit } from "./search/hits";
import { PackedHits, scanHits } from "./search/hits";
import type { Facet } from "./workbench";
import { workbenchPlan, orderUnion, facets } from "./workbench";
import type { BinaryFiles } from "./blobs";
import { pointer } from "./blobs/pointer";
import { nativeResponse } from "./blobs/delivery";
import { capability } from "./capability";
import { insertTerms, projectRevision } from "./commit";
import { parseResource, serializeResource } from "./wire";
import type { SQL, TransactionSQL } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { extract } from "./metadata";
import { installGenerations, requireGeneration } from "./generations";
import { plan, SearchError } from "./query";
export type Access = {
  actor: string;
  epoch: string;
  scopes: string[];
  only?: string[];
};
// The trusted host may supply a fixed grant for isolated fixtures. Resolve
// live grants within the same snapshot as the resources on every request.
export type AccessSource = Access | ((tx: TransactionSQL) => Promise<Access>);
type HistoryPosition = {
  total: number;
  visibility: string;
  since: string | null;
  after?: { at: string; key: string; version: number };
};
type Snapshot = {
  history?: HistoryPosition;
  hits: Hit[] | PackedHits;
  auth: string;
  kind: string;
  includes: string[];
  count: number;
  expires: number;
  included: Map<string, number>;
  edges?: { sources: Map<string, string[]>; count: number };
  elements?: string[];
  facets?: Facet[];
};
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
    async function flush() {
      if (!batch.length) return;
      await tx`insert into resource ${tx(heads)}`;
      await tx`insert into revision ${tx(batch.map((b) => b.revision))}`;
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
  });
}
export class Engine {
  private cursors = new Map<string, { snapshot: Snapshot; offset: number }>();
  constructor(
    private db: SQL,
    readonly base: string,
    private files?: BinaryFiles,
    private includeMode: "indexed" | "extract" = "indexed",
    private hitMode: "packed" | "array" = "packed"
  ) {}
  private async hydrate(r: any) {
    if (!pointer(r)) return r;
    if (!this.files) throw new SearchError("Binary storage unavailable", 503);
    return this.files.hydrate(r);
  }
  private async hydrateEntries(entries: { resource?: any }[]) {
    // Only hydrate keys selected under row security. Never follow an
    // untrusted nested Bundle or a contained resource to the object store.
    for (const entry of entries)
      if (entry.resource?.resourceType === "Binary")
        entry.resource = await this.hydrate(entry.resource);
  }
  private next(snapshot: Snapshot, offset: number) {
    for (const [k, v] of this.cursors)
      if (v.snapshot.expires <= Date.now()) this.cursors.delete(k);
    const live = new Set(Array.from(this.cursors.values(), (c) => c.snapshot));
    live.add(snapshot);
    let slots = 0;
    for (const s of live)
      slots +=
        (s.hits instanceof PackedHits
          ? Math.ceil(s.hits.bytes / 128)
          : s.hits.length) +
        s.included.size +
        (s.edges?.count ?? 0) +
        (s.facets?.length ?? 0);
    if (slots > 500000 || this.cursors.size >= 2048)
      throw new SearchError("Cursor capacity reached", 503);
    const id = randomUUID();
    this.cursors.set(id, { snapshot, offset });
    return this.base + "/" + snapshot.kind + "?_cursor=" + id;
  }
  private scoped<T>(
    source: AccessSource,
    run: (tx: TransactionSQL, grant: Access, stamp: string) => Promise<T>
  ) {
    return this.db.begin(async (tx) => {
      await tx`set transaction isolation level repeatable read read only`;
      const stamp = await requireGeneration(tx);
      const access = typeof source === "function" ? await source(tx) : source;
      await tx`set local role engine_reader`;
      await tx`set local time zone 'UTC'`;
      await tx`select set_config('engine.access',${JSON.stringify(
        access
      )},true)`;
      return run(tx, access, stamp);
    });
  }
  private fingerprint(access: Access, stamp: string) {
    return createHash("sha256")
      .update(JSON.stringify([stamp, access]))
      .digest("hex");
  }
  private resume(params: URLSearchParams, kind: string, auth: string) {
    if (!params.has("_cursor")) return;
    const page = this.cursors.get(params.get("_cursor")!);
    if (
      !page ||
      params.size !== 1 ||
      page.snapshot.kind !== kind ||
      page.snapshot.auth !== auth ||
      page.snapshot.expires <= Date.now()
    )
      throw new SearchError("Search expired. Repeat your search.", 410);
    return page;
  }
  async history(access: AccessSource, path: string) {
    const url = new URL(path, this.base + "/");
    const kind = url.pathname.slice(new URL(this.base).pathname.length + 1);
    const parts =
      /^(?:([A-Z][A-Za-z]+)(?:\/([A-Za-z0-9.-]{1,64}))?\/)?_history$/.exec(
        kind
      );
    if (!parts) throw new SearchError("Unknown history", 404);
    const [, type, id] = parts;
    const params = url.searchParams;
    const page = await this.scoped(access, async (tx, grant, stamp) => {
      const auth = this.fingerprint(grant, stamp);
      const page = this.resume(params, kind, auth);
      let snapshot = page?.snapshot;
      const offset = page?.offset ?? 0;
      if (!snapshot) {
        const since = params.get("_since"),
          limit = params.get("_count") ?? "100";
        if (
          [...params.keys()].some(
            (k) =>
              !["_since", "_count"].includes(k) || params.getAll(k).length > 1
          ) ||
          !/^[1-9]\d{0,3}$/.test(limit) ||
          Number(limit) > 1000 ||
          (since !== null &&
            (!/^\d{4}-\d{2}-\d{2}T/.test(since) ||
              !Number.isFinite(Date.parse(since))))
        )
          throw new SearchError("Unsupported history controls");
        const key = id ? type + "/" + id : null;
        // Revisions are append-only. Save the visibility boundary of the
        // first read, including transactions still open at that instant.
        // A timestamp or a maximum sequence alone cannot exclude late commits.
        const [boundary] =
          await tx`select pg_current_snapshot()::text as visibility,
          count(*)::int as total from revision
          where (${type ?? null}::text is null or split_part(key,'/',1)=${
            type ?? null
          })
          and (${key}::text is null or key=${key})
          and (${since}::timestamptz is null or recorded>=${since}::timestamptz)`;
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
          expires: Date.now() + 120000,
          includes: [],
          included: new Map(),
        };
      }
      const { count, history } = snapshot;
      if (!history) throw new SearchError("History expired", 410);
      const { total, visibility, since, after } = history;
      const key = id ? type + "/" + id : null;
      const rows =
        await tx`select key,version,body,recorded,recorded::text as at from revision
        where (${type ?? null}::text is null or split_part(key,'/',1)=${
          type ?? null
        })
          and (${key}::text is null or key=${key})
          and (${since}::timestamptz is null or recorded>=${since}::timestamptz)
          and (recorded,key,version)<(${after?.at ?? "infinity"}::timestamptz,${
          after?.key ?? ""
        }::text collate "C",${after?.version ?? 0}::integer)
          and pg_visible_in_snapshot(written_by,${visibility}::pg_snapshot)
        order by recorded desc,key desc,version desc limit ${count}`;
      if (rows.length !== Math.min(count, total - offset))
        throw new SearchError("History expired", 410);
      const link = [{ relation: "self", url: url.href }];
      if (offset + count < total) {
        const { at, key, version } = rows.at(-1);
        // A fresh token lets long scans advance. Earlier tokens remain
        // repeatable until their own deadlines.
        link.push({
          relation: "next",
          url: this.next(
            {
              ...snapshot,
              expires: Date.now() + 120000,
              history: { ...history, after: { at, key, version } },
            },
            offset + count
          ),
        });
      }
      return {
        resourceType: "Bundle",
        type: "history",
        total,
        link,
        entry: rows.map((v: any) => ({
          fullUrl: this.base + "/" + v.key,
          ...(v.body !== null ? { resource: parseResource(v.body) } : {}),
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
        })),
      };
    });
    await this.hydrateEntries(page.entry);
    return page;
  }
  async read(access: AccessSource, path: string) {
    if (path.endsWith("/_history")) return this.history(access, path);
    const parts =
      /^([A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64})(?:\/_history\/([1-9][0-9]{0,8}))?$/.exec(
        path
      );
    if (!parts) throw new SearchError("Unknown path", 404);
    const [, key, version] = parts;
    const resource = await this.scoped(access, async (tx) => {
      const [row] =
        await tx`select v.body from revision v join resource r using(key)
        where v.key=${key} and v.version=coalesce(${
          version ?? null
        }::int,r.current_version)`;
      if (!row) throw new SearchError("Unavailable", 404);
      if (row.body === null) throw new SearchError("Deleted", 410);
      return parseResource(row.body);
    });
    return this.hydrate(resource);
  }
  async search(access: AccessSource, path: string) {
    const url = new URL(path, this.base + "/"),
      kind =
        url.pathname === new URL(this.base).pathname + "/Task/$or"
          ? "Task/$or"
          : url.pathname.split("/").at(-1)!;
    const params = url.searchParams;
    const page = await this.scoped(access, async (tx, grant, stamp) => {
      const auth = this.fingerprint(grant, stamp);
      const saved = this.resume(params, kind, auth);
      let snapshot: Snapshot;
      let offset = 0;
      if (saved) ({ snapshot, offset } = saved);
      else {
        const work =
          kind === "Task/$or" || (kind === "Task" && params.has("_facet"))
            ? workbenchPlan(params, kind === "Task/$or")
            : undefined;
        const query = work?.query ?? plan(kind, params);
        offset = query.offset;
        if (query.countSql && !work?.fields.length) {
          const [{ total }] = await tx.unsafe(query.countSql, query.values);
          if (Number(total) > 2147483647)
            throw new SearchError("Total exceeds FHIR integer range", 422);
          return {
            resourceType: "Bundle",
            type: "searchset",
            total: Number(total),
            link: [{ relation: "self", url: url.href }],
            entry: [],
          };
        }
        if (
          this.hitMode === "packed" &&
          !work?.sort &&
          !work?.fields.length &&
          !query.includes.length
        ) {
          snapshot = {
            hits: await scanHits(tx, query.sql, query.values),
            auth,
            kind,
            count: query.count,
            elements: query.elements,
            included: new Map(),
            includes: [],
            expires: Date.now() + 120000,
          };
        } else {
          const hits: Hit[] = await tx.unsafe(
            query.sql + " limit 100001",
            query.values
          );
          if (hits.length > 100000)
            throw new SearchError("Search exceeds snapshot budget", 422);
          if (work?.sort && query.count) await orderUnion(tx, hits, work.sort);
          const counts = work?.fields.length
            ? await facets(tx, hits, work.fields)
            : undefined;
          const included = new Map<string, number>();
          let edges: Snapshot["edges"];
          if (query.includes.length && query.count && hits.length) {
            const codes = JSON.stringify(query.includes);
            const keys = JSON.stringify(hits.map((h) => h.key));
            // Pin edges together with the target versions. A continuation can
            // then answer from the index even if a source has changed owners.
            if (this.includeMode === "indexed") {
              const rows =
                await tx`select t.key as source,t.value as key,r.current_version from resource r
              join term t on split_part(t.value,'/_history/',1) collate "C"=r.key
              where (not r.deleted or t.value<>r.key)
              and t.code in (select jsonb_array_elements_text(${codes}::text::jsonb))
              and t.key in (select jsonb_array_elements_text(${keys}::text::jsonb))
              order by t.key,t.ordinal limit 100001`;
              if (rows.length <= 100000) {
                const sources = new Map<string, string[]>();
                for (const row of rows) {
                  included.set(row.key, row.current_version);
                  const refs = sources.get(row.source);
                  if (refs) refs.push(row.key);
                  else sources.set(row.source, [row.key]);
                }
                edges = { sources, count: rows.length };
              }
            }
            // For high fan-out, keep only distinct targets. Recover the
            // original reference order from each pinned page as it is read.
            if (!edges) {
              const targets =
                await tx`select distinct t.value as key,r.current_version from resource r
              join term t on split_part(t.value,'/_history/',1) collate "C"=r.key
              where (not r.deleted or t.value<>r.key)
              and t.code in (select jsonb_array_elements_text(${codes}::text::jsonb))
              and t.key in (select jsonb_array_elements_text(${keys}::text::jsonb))
              limit 100001`;
              if (targets.length > 100000)
                throw new SearchError("Too many included resources", 422);
              for (const t of targets) included.set(t.key, t.current_version);
            }
          }
          snapshot = {
            included,
            edges,
            hits,
            kind,
            auth,
            count: query.count,
            elements: query.elements,
            facets: counts,
            includes: query.includes,
            expires: Date.now() + 120000,
          };
        }
      }
      const { hits, count, includes } = snapshot;
      const window = hits.slice(offset, offset + count);
      const wanted = JSON.stringify(window);
      const rows = window.length
        ? await tx`select v.key,v.body from jsonb_to_recordset(${wanted}::text::jsonb) p(key text,version integer)
     join revision v using(key,version)`
        : [];
      const byKey = new Map<string, string>(
        rows.map((r: any) => [r.key, r.body])
      );
      const entry = window.map(({ key }) => {
        const body = byKey.get(key);
        if (!body) throw new SearchError("Search expired", 410);
        return {
          fullUrl: this.base + "/" + key,
          resource: parseResource(body),
          search: { mode: "match" },
        };
      });
      if (includes.length && entry.length) {
        const refs = new Set<string>();
        if (snapshot.edges) {
          for (const { key } of window)
            for (const target of snapshot.edges.sources.get(key) ?? [])
              if (!byKey.has(target)) refs.add(target);
        } else {
          for (const { resource } of entry)
            for (const t of extract(resource))
              if (includes.includes(t.code) && !byKey.has(t.value))
                refs.add(t.value);
        }
        if (refs.size) {
          // A versioned reference is an instruction to fetch that revision.
          // Never silently substitute the current state for historical evidence.
          const keys: { key: string; version: number; i: number }[] = [];
          const seen = new Set(
            window.map((h) => h.key + "/_history/" + h.version)
          );
          for (const ref of refs) {
            const head = snapshot.included.get(ref);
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
            await tx`select v.key,v.body from jsonb_to_recordset(${JSON.stringify(
              keys
            )}::text::jsonb) p(key text,version integer,i integer)
          join revision v using(key,version) order by p.i`;
          for (const r of included) {
            if (!r.body) continue;
            entry.push({
              fullUrl: this.base + "/" + r.key,
              resource: parseResource(r.body),
              search: { mode: "include" },
            });
          }
        }
      }
      if (snapshot.elements) {
        const keep = new Set([
          "resourceType",
          "id",
          "meta",
          "modifierExtension",
          ...snapshot.elements,
        ]);
        for (const { resource: r, search } of entry) {
          if (search.mode !== "match") continue;
          for (const key of Object.keys(r))
            if (!keep.has(key.replace(/^_/, ""))) delete r[key];
          r.meta ??= {};
          r.meta.tag ??= [];
          if (!r.meta.tag.some((t: any) => t.code === "SUBSETTED"))
            r.meta.tag.push({
              system:
                "http://terminology.hl7.org/CodeSystem/v3-ObservationValue",
              code: "SUBSETTED",
            });
        }
      }
      const link = [{ relation: "self", url: url.href }];
      if (count && offset + count < hits.length)
        link.push({
          relation: "next",
          url: this.next(snapshot, offset + count),
        });
      return {
        resourceType: "Bundle",
        type: "searchset",
        ...(snapshot.facets?.length
          ? { meta: { extension: structuredClone(snapshot.facets) } }
          : {}),
        total: hits.length,
        link,
        entry,
      };
    });
    await this.hydrateEntries(page.entry);
    return page;
  }
  async handle(request: Request, access: AccessSource) {
    const headers = {
      "content-type": "application/fhir+json",
      "cache-control": "private, no-store",
    };
    try {
      const url = new URL(request.url);
      const prefix = new URL(this.base).pathname + "/";
      if (!url.pathname.startsWith(prefix))
        throw new SearchError("Unknown path", 404);
      let path = url.pathname.slice(prefix.length);
      if (request.method === "POST" && /^[A-Z][A-Za-z]+\/_search$/.test(path)) {
        if (
          request.headers.get("content-type")?.split(";")[0] !==
          "application/x-www-form-urlencoded"
        )
          throw new SearchError("Expected form data", 415);
        for (const [k, v] of new URLSearchParams(await request.text()))
          url.searchParams.append(k, v);
        path = path.split("/")[0];
        url.pathname = prefix + path;
      } else if (
        request.method !== "GET" &&
        !(
          request.method === "HEAD" &&
          /^Binary\/[A-Za-z0-9.-]{1,64}(?:\/_history\/[1-9][0-9]{0,8})?$/.test(
            path
          )
        )
      )
        throw new SearchError("Unsupported method", 405);
      const history = path === "_history" || path.endsWith("/_history");
      const union = path === "Task/$or";
      if (!history && !union && path.includes("/") && url.search)
        throw new SearchError("Unsupported read parameters");
      const body =
        path === "metadata"
          ? capability()
          : history
          ? await this.history(access, url.href)
          : !union && path.includes("/")
          ? await this.read(access, path)
          : await this.search(access, url.href);
      if (body.resourceType === "Binary") {
        const native = nativeResponse(request, body);
        if (native) return native;
      }
      const response = new Response(
        request.method === "HEAD" ? null : serializeResource(body),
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
              code: status === 500 ? "exception" : "invalid",
              diagnostics:
                e instanceof SearchError ? e.message : "Storage error",
            },
          ],
        },
        { headers, status }
      );
    }
  }
}
