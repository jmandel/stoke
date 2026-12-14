import { append } from "./commit";
import { parseResource, serializeResource } from "./wire";
import type { SQL, TransactionSQL } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { extract, generation } from "./metadata";
import { plan, SearchError } from "./query";
export type Access = {
  actor: string;
  epoch: string;
  scopes: string[];
  only?: string[];
};
type Hit = { key: string; version: number };
type Snapshot = {
  hits: Hit[];
  auth: string;
  kind: string;
  includes: string[];
  count: number;
  expires: number;
  included: Map<string, number>;
  elements?: string[];
};
export async function initialize(db: SQL) {
  await db
    .unsafe(await Bun.file(import.meta.dir + "/schema.sql").text())
    .simple();
}
// Trusted fixture loader, never exposed on the HTTP interface.
export async function seed(db: SQL, items: { scope: string; resource: any }[]) {
  await db.begin(async (tx) => {
    for (const { scope, resource } of items) {
      const kind = resource.resourceType,
        key = kind + "/" + resource.id;
      await tx`insert into resource(key,kind,scope,current_version) values (${key},${kind},${scope},1)`;
      await append(tx, resource, 1);
    }
  });
}
export class Engine {
  private cursors = new Map<string, { snapshot: Snapshot; offset: number }>();
  constructor(private db: SQL, readonly base: string) {}
  private next(snapshot: Snapshot, offset: number) {
    for (const [k, v] of this.cursors)
      if (v.snapshot.expires <= Date.now()) this.cursors.delete(k);
    const live = new Set(Array.from(this.cursors.values(), (c) => c.snapshot));
    live.add(snapshot);
    let slots = 0;
    for (const s of live) slots += s.hits.length + s.included.size;
    if (slots > 500000 || this.cursors.size >= 2048)
      throw new SearchError("Cursor capacity reached", 503);
    const id = randomUUID();
    this.cursors.set(id, { snapshot, offset });
    return this.base + "/" + snapshot.kind + "?_cursor=" + id;
  }
  private scoped<T>(access: Access, run: (tx: TransactionSQL) => Promise<T>) {
    return this.db.begin(async (tx) => {
      await tx`set transaction isolation level repeatable read read only`;
      await tx`set local role engine_reader`;
      await tx`set local time zone 'UTC'`;
      await tx`select set_config('engine.access',${JSON.stringify(
        access
      )},true)`;
      return run(tx);
    });
  }
  async read(access: Access, path: string) {
    const parts =
      /^([A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64})(\/_history(?:\/([1-9][0-9]{0,8}))?)?$/.exec(
        path
      );
    if (!parts) throw new SearchError("Unknown path", 404);
    const [, key, history, version] = parts;
    return this.scoped(access, async (tx) => {
      const rows =
        await tx`select v.body,v.version from revision v join resource r using(key)
        where r.key=${key} and (${!!history} or v.version=r.current_version)
        and (${version ?? null}::integer is null or v.version=${
          version ?? null
        }::integer)
        order by v.version desc limit 1001`;
      if (!rows.length) throw new SearchError("Unavailable", 404);
      if (!history || version) {
        if (rows[0].body === null) throw new SearchError("Deleted", 410);
        return parseResource(rows[0].body);
      }
      if (rows.length > 1000)
        throw new SearchError("History exceeds response limit", 422);
      const fullUrl = this.base + "/" + key;
      return {
        resourceType: "Bundle",
        type: "history",
        total: rows.length,
        entry: rows.map((v: any) => ({
          fullUrl,
          ...(v.body !== null ? { resource: parseResource(v.body) } : {}),
          request: { method: v.body === null ? "DELETE" : "PUT", url: key },
          response: {
            status:
              v.body === null
                ? "204 No Content"
                : v.version === 1
                ? "201 Created"
                : "200 OK",
            location: key + "/_history/" + v.version,
            etag: 'W/"' + v.version + '"',
          },
        })),
      };
    });
  }
  async search(access: Access, path: string) {
    const url = new URL(path, this.base + "/"),
      kind = url.pathname.split("/").at(-1)!;
    const auth = createHash("sha256")
      .update(JSON.stringify([generation, access]))
      .digest("hex");
    const params = url.searchParams;
    const cursor = params.get("_cursor");
    const saved = cursor && this.cursors.get(cursor);
    if (
      cursor !== null &&
      (!saved ||
        params.size !== 1 ||
        saved.snapshot.kind !== kind ||
        saved.snapshot.auth !== auth ||
        saved.snapshot.expires <= Date.now())
    )
      throw new SearchError("Search expired. Repeat your search.", 410);
    return this.scoped(access, async (tx) => {
      let snapshot: Snapshot;
      let offset = 0;
      if (saved) ({ snapshot, offset } = saved);
      else {
        const query: ReturnType<typeof plan> & {
          offset?: number;
          elements?: string[];
        } = plan(kind, params);
        offset = query.offset ?? 0;
        const hits: Hit[] = await tx.unsafe(query.sql, query.values);
        if (hits.length > 100000)
          throw new SearchError("Search exceeds snapshot budget", 422);
        const included = new Map<string, number>();
        if (query.includes.length && query.count && hits.length) {
          const targets =
            await tx`select distinct r.key, r.current_version from resource r
             join term t on t.value=r.key where not r.deleted
             and t.code in (select jsonb_array_elements_text(${JSON.stringify(
               query.includes
             )}::text::jsonb))
             and t.key in (select jsonb_array_elements_text(${JSON.stringify(
               hits.map((h) => h.key)
             )}::text::jsonb))
             limit 100001`;
          if (targets.length > 100000)
            throw new SearchError("Too many included resources", 422);
          for (const t of targets) included.set(t.key, t.current_version);
        }
        snapshot = {
          included,
          hits,
          kind,
          auth,
          count: query.count,
          elements: query.elements,
          includes: query.includes,
          expires: Date.now() + 120000,
        };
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
        for (const { resource } of entry)
          for (const t of extract(resource))
            if (includes.includes(t.code) && !byKey.has(t.value))
              refs.add(t.value);
        if (refs.size) {
          const keys = [...refs]
            .filter((key) => snapshot.included.has(key))
            .map((key, i) => ({ key, version: snapshot.included.get(key), i }));
          const included =
            await tx`select v.key,v.body from jsonb_to_recordset(${JSON.stringify(
              keys
            )}::text::jsonb) p(key text,version integer,i integer)
          join revision v using(key,version) order by p.i`;
          if (included.length !== keys.length)
            throw new SearchError("Search expired", 410);
          for (const r of included)
            entry.push({
              fullUrl: this.base + "/" + r.key,
              resource: parseResource(r.body),
              search: { mode: "include" },
            });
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
        total: hits.length,
        link,
        entry,
      };
    });
  }
  async handle(request: Request, access: Access) {
    const headers = {
      "content-type": "application/fhir+json",
      "cache-control": "private, no-store",
    };
    try {
      const url = new URL(request.url);
      const prefix = new URL(this.base).pathname + "/";
      if (!url.pathname.startsWith(prefix))
        throw new SearchError("Unknown path", 404);
      if (request.method !== "GET") throw new SearchError("Expected GET", 405);
      const path = url.pathname.slice(prefix.length);
      if (path.includes("/") && url.search)
        throw new SearchError("Unsupported read parameters");
      const body = path.includes("/")
        ? await this.read(access, path)
        : await this.search(access, url.href);
      const response = new Response(serializeResource(body), { headers });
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
