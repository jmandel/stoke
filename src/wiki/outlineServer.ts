import { archiveRoot } from "./archive";
import {scanAll, ScanCountMismatch} from "../scan";
// A space's page outline, kept by the proxy (GET /fhir/Group/<id>/$outline): one light row per
// published page or template (id, title, parent, order, last edited, labels, home, template), so the
// Pages view, the reading trail, page titles for [[links]] and Find can draw and filter 1,445 pages at
// once without reading any page (FHIR-I: 19 KB gzipped, against about 31 MB for the pages themselves).
//
// Built on first request from a lean scan of the space's Compositions, then kept current from the
// proxy's own committed writes (every page write goes through it). Writes that bypass the proxy (an
// import straight to HAPI) are caught by a quiet refresh: after REFRESH_MS a request answers from
// memory and asks HAPI in the background for pages changed since the last look (`_lastUpdated=gt`);
// a full rebuild every REBUILD_MS also drops pages deleted around the proxy.
import { CS_WIKI, EXT_PAGE, isDraft, meetingOf, pageTypeOf } from "./model";

export interface OutlineRow {
  id: string; title: string; parent?: string; order?: number;
  /** Last edited (Composition.date; for a ported page, Confluence's last edit). */
  date?: string;
  /** Labels (the page's `Labels` property), lower case. */
  labels?: string[];
  home?: true; template?: true; meeting?: ReturnType<typeof meetingOf>;
}
const REFRESH_MS = 60_000, REBUILD_MS = 60 * 60_000;
const LEAN = "_elements=title,type,category,subject,status,date,extension,event";
const ref = (r: string | undefined, type: string) => (r?.startsWith(`${type}/`) ? r.slice(type.length + 1).split("/")[0] : undefined);

/** The outline row for a Composition, or undefined when it is no published page (a draft, another type, entered in error). */
export function outlineRow(c: any): OutlineRow | undefined {
  if (c?.resourceType !== "Composition" || isDraft(c) || archiveRoot(c)) return;
  const type = pageTypeOf(c);
  if (type !== "wiki-page" && type !== "wiki-template") return;
  if (c.status !== "final" && c.status !== "amended") return;
  const ext = (url: string) => (c.extension || []).find((e: any) => e.url === url);
  const labels = (c.extension || []).filter((e: any) => e.url.endsWith("/page-property") && e.extension?.find((x: any) => x.url === "key")?.valueCode === "labels")
    .flatMap((e: any) => String(e.extension?.find((x: any) => x.url === "text")?.valueString ?? "").split(",")).map((x: string) => x.trim().toLowerCase()).filter(Boolean);
  const row: OutlineRow = { id: c.id, title: c.title ?? "" };
  const parent = ref(ext(EXT_PAGE.parent)?.valueReference?.reference, "Composition");
  if (parent) row.parent = parent;
  const order = ext(EXT_PAGE.order)?.valueDecimal;
  if (order != null) row.order = order;
  if (c.date) row.date = c.date;
  const meeting = meetingOf(c);
  if (meeting) row.meeting = meeting;
  if (labels.length) row.labels = labels;
  if ((c.category || []).some((cc: any) => (cc.coding || []).some((x: any) => x.code === "home"))) row.home = true;
  if (type === "wiki-template") row.template = true;
  return row;
}

interface SpaceOutline { rows: Map<string, OutlineRow>; builtAt: number; checkedAt: number; since: string; refreshing?: Promise<void>; json?: string }

export function outlineService(opts: { upstream: string }) {
  const spaces = new Map<string, SpaceOutline>();
  /** Every page id -> its space, for a delete (which names only the page). */
  const spaceOf = new Map<string, string>();
  const get = async (path: string) => {
    const r = await fetch(`${opts.upstream}/${path}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
    if (!r.ok) throw new Error(`HAPI ${r.status} for ${path.slice(0, 120)}`);
    return r.json();
  };
  // Bound offset scans to the start of this read. A continuing bulk import can
  // otherwise insert new IDs ahead of each offset and repeat whole rows.
  const scan=(groupId:string,until:string,extra="")=>scanAll(`Composition?subject=Group/${groupId}&type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)},${encodeURIComponent(`${CS_WIKI}|wiki-template`)}&status=final,amended&${LEAN}&_count=500&_lastUpdated=le${encodeURIComponent(until)}${extra}`,get,extra ? 1 : 3);
  const maxDate = (cs: any[], prev: string) => cs.reduce((m, c) => (c.meta?.lastUpdated && c.meta.lastUpdated > m ? c.meta.lastUpdated : m), prev);
  const put = (groupId: string, o: SpaceOutline, c: any) => {
    const row = outlineRow(c);
    if (row) { o.rows.set(row.id, row); spaceOf.set(row.id, groupId); } else if (c?.id) o.rows.delete(c.id);
    o.json = undefined;
  };
  // Record writes that land after the cutoff, including deletions whose
  // original space may not yet be known during a cold build.
  const scans = new Set<Map<string, any>>();
  async function snapshot(groupId: string, until: string, extra?: string) {
    const changes = new Map<string, any>();
    scans.add(changes);
    try {
      // A publication can move an existing row past the cutoff between
      // offset reads and the final count. Discard that entire read and
      // try once with a fresh cutoff. Keep commits from both attempts.
      const cs = await scan(groupId, until, extra).catch(error => {
        if (!(error instanceof ScanCountMismatch)) throw error;
        return scan(groupId, new Date().toISOString(), extra);
      });
      return { cs, changes };
    } finally { scans.delete(changes); }
  }
  async function build(groupId: string) {
    const t0 = Date.now();
    const until = new Date(t0).toISOString();
    const {cs, changes} = await snapshot(groupId, until);
    const o: SpaceOutline = { rows: new Map(), builtAt: Date.now(), checkedAt: Date.now(), since: maxDate(cs, "") || until };
    for (const c of cs) if (!changes.has(c.id)) put(groupId, o, c);
    for (const c of changes.values()) if (ref(c?.subject?.reference, "Group") === groupId) put(groupId, o, c);
    spaces.set(groupId, o);
    console.log(`outline Group/${groupId}: ${o.rows.size} pages in ${Date.now() - t0} ms`);
  }
  /** Pages changed around the proxy since the last look. */
  async function refresh(groupId: string, o: SpaceOutline) {
    o.checkedAt = Date.now();
    if (!o.since) return;
    const {cs, changes} = await snapshot(groupId, new Date(o.checkedAt).toISOString(), `&_lastUpdated=gt${encodeURIComponent(o.since)}`);
    for (const c of cs) if (!changes.has(c.id)) put(groupId, o, c);
    o.since = maxDate(cs, o.since);
  }
  const builds = new Map<string, Promise<void>>();
  const buildOnce = (g: string) => {
    let p = builds.get(g);
    if (!p) { p = build(g).finally(() => builds.delete(g)); builds.set(g, p); }
    return p;
  };
  return {
    /** The space's outline as JSON (an array of rows). */
    async json(groupId: string): Promise<string> {
      let o = spaces.get(groupId);
      if (!o) { await buildOnce(groupId); o = spaces.get(groupId)!; }
      else if (Date.now() - o.builtAt > REBUILD_MS) buildOnce(groupId).catch((e) => console.error("outline rebuild failed:", e?.message));
      else if (Date.now() - o.checkedAt > REFRESH_MS && !o.refreshing) {
        const cur = o;
        cur.refreshing = refresh(groupId, cur).catch((e) => console.error("outline refresh failed:", e?.message)).finally(() => { cur.refreshing = undefined; });
      }
      if (!o.json) o.json = JSON.stringify([...o.rows.values()]);
      return o.json;
    },
    /** After a committed transaction: the Compositions it wrote (as HAPI answered) and the ones it deleted. */
    committed(written: any[], deleted: string[]) {
      for (const c of written) {
        const g = ref(c?.subject?.reference, "Group");
        for (const changes of scans) changes.set(c.id, c);
        const was = spaceOf.get(c.id);
        const o = g ? spaces.get(g) : undefined;
        if (o) put(g!, o, c);
        // A page moved to another space leaves the old one.
        if (was && was !== g) { const old = spaces.get(was); if (old) { old.rows.delete(c.id); old.json = undefined; } }
      }
      for (const id of deleted) {
        for (const changes of scans) changes.set(id, undefined);
        const g = spaceOf.get(id);
        const o = g ? spaces.get(g) : undefined;
        if (o) { o.rows.delete(id); o.json = undefined; }
        spaceOf.delete(id);
      }
    },
  };
}
