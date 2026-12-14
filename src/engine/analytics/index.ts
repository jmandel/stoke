import { requireGeneration } from "../generations";
// Public analytical input only. No connection to HAPI, external storage,
// user-selected identity, or public API endpoint.
import type { SQL, TransactionSQL } from "bun";
import { events, seedId } from "../../analytics/archive";
import { eligible } from "../../analytics/project";
import { EXT, NS } from "../../model";
import { parseResource } from "../wire";

type Visit = (resource: any, historical: boolean) => void | Promise<void>;
const queries = {
  // Keep a bounded batch of bodies in memory. Only retained keys survive
  // between passes. Deleted and restricted heads suppress their whole history.
  current: `select r.key,r.current_version as version,v.body,v.recorded from resource r
   join revision v on v.key=r.key and v.version=r.current_version
   where r.scope='public' and not r.deleted and r.kind in
   ('Task','Composition','Communication','Provenance','Questionnaire','QuestionnaireResponse','Basic','Group','MeasureReport','List','Practitioner')
   order by r.key`,
  history: `select r.key,v.version,v.body,v.recorded from resource r
   join revision v on v.key=r.key and v.version<r.current_version
   where r.scope='public' and not r.deleted and r.kind='Composition' and v.body is not null
   order by r.key,v.version`,
};
function unpack(row: any) {
  if (row.body == null) throw Error("Missing current analytics version");
  const r = parseResource(row.body);
  if (row.key !== r.resourceType + "/" + r.id || r.meta?.versionId !== String(row.version))
    throw Error("Inconsistent analytics revision identity");
  // On native imports meta already holds the original timestamp when known.
  r.meta.lastUpdated ??= row.recorded.toISOString();
  return r;
}
async function* scan(tx: TransactionSQL, kind: keyof typeof queries) {
  await tx.unsafe("declare analytics_rows no scroll cursor for " + queries[kind]);
  for (;;) {
    const page = await tx`fetch forward 64 from analytics_rows`;
    if (!page.length) break;
    for (const row of page) yield row;
  }
  await tx`close analytics_rows`;
}

// Aggregate resources can mix targets. Restrict them before the visitor sees
// any rows, even though the downstream Parquet builder also joins target IDs.
function restrict(r: any, visible: Set<string>) {
  function allowed(ref: unknown) {
    if (typeof ref !== "string") return false;
    const path = ref.startsWith(NS + "/") ? ref.slice(NS.length + 1) : ref;
    return visible.has(path.startsWith("Composition/") ? path : path.split("/_history/")[0]);
  }
  const hiddenTarget = (ref: unknown) =>
    typeof ref === "string" &&
    /^(Task|Composition|Basic|Group|Practitioner|QuestionnaireResponse|Communication)\//.test(
      ref.startsWith(NS + "/") ? ref.slice(NS.length + 1) : ref
    ) &&
    !allowed(ref);
  // Scrub structured, cross-scope links before FHIRPath evaluation. Skip a
  // repeated association as a unit rather than leaving a blank join target.
  function scrub(node: any): void {
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node) as [string, any][]) {
      if (!child || typeof child !== "object") continue;
      if (Array.isArray(child)) {
        node[key] = child.filter((e) => {
          if (
            hiddenTarget(e?.reference) ||
            hiddenTarget(e?.valueReference?.reference) ||
            hiddenTarget(e?.valueUri)
          )
            return false;
          if (
            e?.url === EXT.link &&
            e.extension?.some((x: any) => x.url === "target" && !allowed(x.valueReference?.reference))
          )
            return false;
          if (key === "member" && hiddenTarget(e?.entity?.reference)) return false;
          scrub(e);
          return true;
        });
      } else if (hiddenTarget(child.reference)) delete node[key];
      else scrub(child);
    }
  }
  switch (r.resourceType) {
    case "List":
      r.entry = r.entry?.filter((e: any) => allowed(e.item?.reference));
      return !!r.entry?.length;
    case "MeasureReport":
      r.group = r.group?.filter((g: any) => allowed(g.code?.coding?.[0]?.code));
      return !!r.group?.length;
    case "Provenance":
      if (!r.target.every((t: any) => allowed(t.reference))) return false;
      break;
    case "Communication":
      if (!allowed(r.partOf?.[0]?.reference)) return false;
      break;
    case "QuestionnaireResponse":
      if (hiddenTarget(r.subject?.reference)) return false;
      break;
  }
  scrub(r);
  return true;
}

async function activity(tx: TransactionSQL, manifest: any, visible: Set<string>, visit: Visit) {
  const seen = new Set<string>();
  for (const e of manifest.entry ?? []) {
    const key = e.item?.reference;
    if (typeof key !== "string" || !key.startsWith("DocumentReference/" + seedId + "-") || seen.has(key))
      throw Error("Invalid activity manifest");
    seen.add(key);
    const [row] = await tx`select r.key,v.version,v.body,v.recorded from resource r
      join revision v on v.key=r.key and v.version=r.current_version
      where r.scope='public' and not r.deleted and r.key=${key}`;
    if (!row) throw Error("Incomplete public activity archive");
    const doc = unpack(row);
    if (doc.status !== "current" || doc.meta?.security?.length || !doc.content?.[0]?.attachment?.data)
      throw Error("Unavailable activity archive");
    for (const event of events(doc)) {
      if (
        event.meta?.security?.length ||
        !visible.has(event.entity?.[0]?.what?.reference) ||
        !visible.has(event.entity?.[1]?.what?.reference)
      )
        continue;
      const pending = visit(event, false);
      if (pending) await pending;
    }
  }
}

export async function extract(db: SQL, start: (snapshot: string) => void, visit: Visit) {
  await db.begin(async (tx) => {
    await tx`set transaction isolation level repeatable read read only`;
    await requireGeneration(tx);
    await tx`set local role engine_reader`;
    await tx`set local time zone 'UTC'`;
    const [clock] = await tx`select transaction_timestamp() as instant,
      set_config('engine.access','{"scopes":["public"]}',true)`;
    start(clock.instant.toISOString());

    const visible = new Set<string>();
    let manifest;
    for await (const row of scan(tx, "current")) {
      const r = unpack(row);
      if (row.key === "List/" + seedId && r.status === "current" && !r.meta?.security?.length) manifest = r;
      if (eligible(r) || (r.resourceType === "Practitioner" && !r.meta.security?.length)) {
        visible.add(row.key);
        if (r.resourceType === "Composition") visible.add(row.key + "/_history/" + row.version);
      }
    }
    // A submitted page or template can point at a specific revision. Never
    // expose that link when only the current page was approved for export.
    for await (const row of scan(tx, "history")) {
      if (visible.has(row.key) && eligible(unpack(row))) visible.add(row.key + "/_history/" + row.version);
    }
    if (manifest) await activity(tx, manifest, visible, visit);
    for (const kind of ["current", "history"] as const) {
      for await (const row of scan(tx, kind)) {
        if (!visible.has(row.key) || row.key.startsWith("Practitioner/")) continue;
        const r = unpack(row);
        if (!eligible(r) || !restrict(r, visible)) continue;
        const pending = visit(r, kind === "history");
        if (pending) await pending;
      }
    }
  });
}
