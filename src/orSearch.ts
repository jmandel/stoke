// Small unions and explicit accurate requests use all distinct IDs sorted once.
// Large interactive searches first show a bounded preview. Every page reads
// only its own full Tasks from HAPI. The proxy can cache ordered IDs using the
// same write invalidation as the individual FHIR searches.
import {hasChild,matchingParents} from "./childSearch";
import { fullTextPages, isSearchMatch, scanPages } from "./scan";
export const MAX_WINDOW = 1000;
export const EXACT_TOTAL = 5000;
export const CHUNK = 100;
/** On the answer Bundle: the union has at least this many matches (when the exact total is not known). */
export const EXT_TOTAL_AT_LEAST = "https://stoke.exe.xyz/fhir/StructureDefinition/total-at-least";

export interface OrIO {
  get: (path: string) => Promise<any>;
  sortedIds?: (load: () => Promise<string[]>) => Promise<string[]>;
}

const PRIORITY = ["stat", "asap", "urgent", "routine"];
const STATUS = [
  "draft",
  "requested",
  "received",
  "accepted",
  "ready",
  "in-progress",
  "on-hold",
  "completed",
  "cancelled",
  "failed",
  "rejected",
  "entered-in-error",
];
/** For each sort parameter: the elements that carry it, and its comparable value. */
const KEYS: Record<string, { el: string; key: (t: any) => string | number }> = {
  _lastUpdated: { el: "", key: (t) => t.meta?.lastUpdated ?? "" },
  modified: { el: "lastModified", key: (t) => t.lastModified ?? "" },
  "authored-on": { el: "authoredOn", key: (t) => t.authoredOn ?? "" },
  "priority-order": { el: "priority", key: (t) => PRIORITY.indexOf(t.priority ?? "routine") + 1 || 4 },
  "status-order": { el: "status", key: (t) => STATUS.indexOf(t.status) },
  identifier: {
    el: "identifier",
    key: (t) => {
      const k = String(t.identifier?.[0]?.value ?? "");
      const m = /^(.*-)(\d+)$/.exec(k);
      return m ? `${m[1]}${m[2].padStart(10, "0")}` : k;
    },
  },
  summary: { el: "description", key: (t) => String(t.description ?? "").toLowerCase() },
  code: { el: "code", key: (t) => t.code?.coding?.[0]?.code ?? "" },
  due: { el: "restriction", key: (t) => t.restriction?.period?.end ?? "" },
};
/** "-_lastUpdated,priority-order" -> a comparator over lean Tasks, and the elements it needs. */
export function sortPlan(sort: string) {
  const parts = sort
    .split(",")
    .filter(Boolean)
    .map((s) => ({ desc: s.startsWith("-"), k: KEYS[s.replace(/^-/, "")] ?? KEYS._lastUpdated }));
  const cmp = (a: any, b: any) => {
    for (const p of parts) {
      const x = p.k.key(a),
        y = p.k.key(b);
      if (x !== y) return (x < y ? -1 : 1) * (p.desc ? -1 : 1);
    }
    return String(a.id).localeCompare(String(b.id));
  };
  return { cmp, elements: [...new Set(["id", ...parts.map((p) => p.k.el).filter(Boolean)])].join(",") };
}

const entries = (b: any) => (b?.entry || []).filter(isSearchMatch).map((e: any) => e.resource).filter(Boolean);
const nextOf = (b: any) => b?.link?.find((l: any) => l.relation === "next")?.url?.replace(/^.*?\/fhir\/?/, "");

const fullText = (branch:string) => new URLSearchParams(branch.split("?")[1]).has("_text");

async function orderedIds(io: OrIO, branches: string[], sort: string) {
  const { cmp, elements } = sortPlan(sort);
  const found = new Map<string, any>();
  // Read into a single map so overlapping branches never multiply working memory.
  const expanded = branches.length===1 && hasChild(branches[0]) ? await matchingParents(branches[0],io.get) : branches;
  for (const branch of expanded) {
    if(fullText(branch)){
      for await(const {matches} of fullTextPages(branch+"&_elements="+elements+"&_total=none&_count=1000",io.get)){
        for(const row of matches)found.set(row.id,row);
      }
      continue;
    }
    for await (const rows of scanPages(branch + "&_elements=" + elements + "&_count=1000", io.get)) {
      for (const row of rows) found.set(row.id, row);
    }
  }
  return [...found.values()].sort(cmp).map((t) => t.id);
}

export interface OrPage {
  bundle: any;
  total?: number;
  atLeast?: number;
  capped: boolean;
}

/** One page of the union of `branches` (each `Task?…` without _sort), sorted by `sort`. */
export async function orSearch(
  io: OrIO,
  branches: string[],
  sort: string,
  count: number,
  offset: number,
  accurate = false,
): Promise<OrPage> {
  const { cmp, elements } = sortPlan(sort);
  const want = Math.min(MAX_WINDOW, offset + count);
  let ids: string[] = [];
  let total: number | undefined, atLeast: number | undefined;
  const child=branches.some(hasChild);
  if(child && branches.length!==1)throw Error("Use hasChild with AND only");
  if (!accurate && !child && !branches.some(fullText)) {
    const heads = await Promise.all(
      branches.map(async (br) => {
        const rows: any[] = [];
        let path: string | undefined =
          br + "&_sort=" + sort + ",_id&_count=" + want + "&_total=accurate&_elements=" + elements;
        let total: number | undefined;
        while (path && rows.length < want) {
          const b = await io.get(path);
          total ??= b.total;
          rows.push(...entries(b));
          path = nextOf(b);
        }
        if (total == null || rows.length < Math.min(total, want))
          throw Error("Incomplete branch search. Refresh the list.");
        return { rows, total };
      }),
    );
    const sum = heads.reduce((n, h) => n + h.total, 0);
    if (heads.every((h) => h.total === h.rows.length) || sum > EXACT_TOTAL) {
      ids = [
        ...new Set<string>(
          heads
            .flatMap((h) => h.rows)
            .sort(cmp)
            .map((t) => t.id),
        ),
      ];
      if (heads.every((h) => h.total === h.rows.length)) total = ids.length;
      else atLeast = Math.max(ids.length, ...heads.map((h) => h.total));
    }
  }
  if (total === undefined && atLeast === undefined) {
    const load = () => orderedIds(io, branches, sort);
    ids = await (io.sortedIds ? io.sortedIds(load) : load());
    total = ids.length;
  }
  const window = ids.slice(offset, offset + count);
  const full = new Map<string, any>();
  for (let i = 0; i < window.length; i += CHUNK) {
    const chunk = window.slice(i, i + CHUNK);
    for (const r of entries(await io.get("Task?_id=" + chunk.join(",") + "&_count=" + chunk.length))) full.set(r.id, r);
  }
  if (window.some((id) => !full.has(id))) throw Error("The issue list changed during the search. Refresh the list.");
  const capped = total === undefined && offset + count >= MAX_WINDOW;
  const more = !capped && offset + count < (total ?? atLeast!);
  const next =
    "Task/$or?" +
    branches.map((b) => "branch=" + encodeURIComponent(b)).join("&") +
    "&_sort=" +
    encodeURIComponent(sort) +
    "&_count=" +
    count +
    "&_offset=" +
    (offset + count) +
    (accurate ? "&_total=accurate" : "");
  const bundle = {
    resourceType: "Bundle",
    type: "searchset",
    ...(total !== undefined ? { total } : { extension: [{ url: EXT_TOTAL_AT_LEAST, valueInteger: atLeast }] }),
    link: more ? [{ relation: "next", url: next }] : [],
    entry: window.map((id) => ({ resource: full.get(id) })),
  };
  return { bundle, total, atLeast, capped };
}
