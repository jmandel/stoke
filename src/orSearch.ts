// A query with OR (`assignee = lloyd OR reporter = lloyd`) is several FHIR searches whose union is
// the answer. The proxy runs it (GET Task/$or?branch=…&branch=…&_sort=…&_count=…&_offset=…), so no
// id list ever travels: each branch is asked only for its first offset+count matches in sort order,
// as lean rows (id and the sort's element); the rows are merged, de-duplicated and sorted here; and
// only the page asked for is read in full, by id, at most CHUNK ids a request. The total is exact while
// the branches together match at most EXACT_TOTAL (their ids are read to de-duplicate); above that it is
// a lower bound (the largest branch), and paging stops at MAX_WINDOW ("narrow the search").
export const MAX_WINDOW = 1000;
export const EXACT_TOTAL = 5000;
export const CHUNK = 100;
/** On the answer Bundle: the union has at least this many matches (when the exact total is not known). */
export const EXT_TOTAL_AT_LEAST = "https://stoke.exe.xyz/fhir/StructureDefinition/total-at-least";

export interface OrIO { get: (path: string) => Promise<any> }

const PRIORITY = ["stat", "asap", "urgent", "routine"];
const STATUS = ["draft", "requested", "received", "accepted", "ready", "in-progress", "on-hold", "completed", "cancelled", "failed", "rejected", "entered-in-error"];
/** For each sort parameter: the elements that carry it, and its comparable value. */
const KEYS: Record<string, { el: string; key: (t: any) => string | number }> = {
  _lastUpdated: { el: "", key: (t) => t.meta?.lastUpdated ?? "" },
  modified: { el: "lastModified", key: (t) => t.lastModified ?? "" },
  "authored-on": { el: "authoredOn", key: (t) => t.authoredOn ?? "" },
  "priority-order": { el: "priority", key: (t) => PRIORITY.indexOf(t.priority ?? "routine") + 1 || 4 },
  "status-order": { el: "status", key: (t) => STATUS.indexOf(t.status) },
  identifier: { el: "identifier", key: (t) => { const k = String(t.identifier?.[0]?.value ?? ""); const m = /^(.*-)(\d+)$/.exec(k); return m ? `${m[1]}${m[2].padStart(10, "0")}` : k; } },
  summary: { el: "description", key: (t) => String(t.description ?? "").toLowerCase() },
  code: { el: "code", key: (t) => t.code?.coding?.[0]?.code ?? "" },
  due: { el: "restriction", key: (t) => t.restriction?.period?.end ?? "" },
};
/** "-_lastUpdated,priority-order" -> a comparator over lean Tasks, and the elements it needs. */
export function sortPlan(sort: string) {
  const parts = sort.split(",").filter(Boolean).map((s) => ({ desc: s.startsWith("-"), k: KEYS[s.replace(/^-/, "")] ?? KEYS._lastUpdated }));
  const cmp = (a: any, b: any) => {
    for (const p of parts) {
      const x = p.k.key(a), y = p.k.key(b);
      if (x !== y) return (x < y ? -1 : 1) * (p.desc ? -1 : 1);
    }
    return String(a.id).localeCompare(String(b.id));
  };
  return { cmp, elements: [...new Set(["id", ...parts.map((p) => p.k.el).filter(Boolean)])].join(",") };
}

const entries = (b: any) => (b?.entry || []).map((e: any) => e.resource).filter(Boolean);
const nextOf = (b: any) => b?.link?.find((l: any) => l.relation === "next")?.url?.replace(/^.*?\/fhir\/?/, "");

/** Every id a branch matches (lean pages of 1000 by _offset in _id order: HAPI's next links stop after about 3,000), up to `cap`; undefined when there are more. */
async function allIds(io: OrIO, branch: string, cap: number): Promise<Set<string> | undefined> {
  const ids = new Set<string>();
  for (let offset = 0; ; offset += 1000) {
    const rs = entries(await io.get(`${branch}&_elements=id&_sort=_id&_count=1000${offset ? `&_offset=${offset}` : ""}`));
    for (const r of rs) ids.add(r.id);
    if (ids.size > cap) return undefined;
    if (rs.length < 1000) return ids;
  }
}

export interface OrPage { bundle: any; total?: number; atLeast?: number; capped: boolean }

/** One page of the union of `branches` (each `Task?…` without _sort), sorted by `sort`. */
export async function orSearch(io: OrIO, branches: string[], sort: string, count: number, offset: number): Promise<OrPage> {
  const { cmp, elements } = sortPlan(sort);
  const want = Math.min(MAX_WINDOW, offset + count);
  // The top `want` of each branch, lean, with each branch's own total.
  const heads = await Promise.all(branches.map(async (br) => {
    const rows: any[] = [];
    let path: string | undefined = `${br}&_sort=${sort}&_count=${Math.min(want, 1000)}&_total=accurate&_elements=${elements}`;
    let total: number | undefined;
    while (path && rows.length < want) {
      const b = await io.get(path);
      total ??= b.total;
      rows.push(...entries(b));
      path = nextOf(b);
    }
    return { rows: rows.slice(0, want), total: total ?? rows.length };
  }));
  const seen = new Set<string>();
  const merged = heads.flatMap((h) => h.rows).sort(cmp).filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  const window = merged.slice(offset, offset + count);
  // The total: exact when the branches are small enough to de-duplicate by id; else at least the largest.
  const sum = heads.reduce((n, h) => n + h.total, 0);
  let total: number | undefined, atLeast: number | undefined;
  if (heads.length === 1 || sum <= heads.reduce((n, h) => Math.max(n, h.total), 0)) total = sum;
  else if (sum <= EXACT_TOTAL) {
    const sets = await Promise.all(branches.map((br) => allIds(io, br, EXACT_TOTAL)));
    total = sets.every(Boolean) ? new Set(sets.flatMap((s) => [...s!])).size : undefined;
  }
  if (total === undefined) atLeast = Math.max(merged.length, ...heads.map((h) => h.total));
  // The page itself, read in full by id.
  const full = new Map<string, any>();
  for (let i = 0; i < window.length; i += CHUNK) {
    const ids = window.slice(i, i + CHUNK).map((r) => r.id);
    for (const r of entries(await io.get(`Task?_id=${ids.join(",")}&_count=${ids.length}`))) full.set(r.id, r);
  }
  const capped = offset + count >= MAX_WINDOW && (total ?? atLeast ?? 0) > MAX_WINDOW;
  const more = offset + count < Math.min(MAX_WINDOW, total ?? atLeast ?? merged.length) && merged.length > offset + count;
  const bundle = {
    resourceType: "Bundle", type: "searchset",
    ...(total !== undefined ? { total } : { extension: [{ url: EXT_TOTAL_AT_LEAST, valueInteger: atLeast }] }),
    link: more ? [{ relation: "next", url: `Task/$or?${branches.map((b) => `branch=${encodeURIComponent(b)}`).join("&")}&_sort=${encodeURIComponent(sort)}&_count=${count}&_offset=${offset + count}` }] : [],
    entry: window.map((r) => full.get(r.id)).filter(Boolean).map((resource) => ({ resource })),
  };
  return { bundle, total, atLeast, capped };
}
