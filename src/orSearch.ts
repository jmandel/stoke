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
const DATE_SORT_RE =
  /^((?!0000)\d{4})(?:-(0[1-9]|1[0-2])(?:-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?(Z|([+-])((?:0\d|1[0-3]):[0-5]\d|14:00))?)?)?)?$/;

/** Parse a FHIR date/dateTime/instant to UTC microseconds for exact cross-timezone sorting (null if absent). */
function sortInstant(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !raw) return null;
  const m = DATE_SORT_RE.exec(raw);
  if (!m) return null;
  const d = new Date(0);
  d.setUTCFullYear(Number(m[1]), (m[2] ? Number(m[2]) : 1) - 1, m[3] ? Number(m[3]) : 1);
  d.setUTCHours(m[4] ? Number(m[4]) : 0, m[5] ? Number(m[5]) : 0, m[6] ? Number(m[6]) : 0, 0);
  let utcSec = BigInt(d.getTime()) / 1000n;
  if (m[8] && m[8] !== "Z" && m[10]) {
    const [oh, om] = m[10].split(":").map(Number);
    utcSec -= BigInt(oh * 3600 + om * 60) * (m[9] === "+" ? 1n : -1n);
  }
  let micro = 0n;
  const frac = m[7];
  if (frac) {
    if (frac.length <= 6) micro = BigInt(frac.padEnd(6, "0"));
    else {
      const head = BigInt(frac.slice(0, 6));
      const tail = frac.slice(6);
      const first = tail[0];
      const restNonZero = /[1-9]/.test(tail.slice(1));
      micro = first > "5" || (first === "5" && (restNonZero || head % 2n === 1n)) ? head + 1n : head;
    }
  }
  return utcSec * 1_000_000n + micro;
}

/** For each sort parameter: the elements that carry it, and its comparable value (null sorts last). */
const KEYS: Record<string, { el: string; key: (t: any) => string | number | bigint | null }> = {
  _lastUpdated: { el: "", key: (t) => sortInstant(t.meta?.lastUpdated) },
  modified: { el: "lastModified", key: (t) => sortInstant(t.lastModified) },
  "authored-on": { el: "authoredOn", key: (t) => sortInstant(t.authoredOn) },
  "priority-order": { el: "priority", key: (t) => PRIORITY.indexOf(t.priority ?? "routine") + 1 || 4 },
  "status-order": { el: "status", key: (t) => STATUS.indexOf(t.status) },
  identifier: {
    el: "identifier",
    key: (t) => {
      const raw = t.identifier?.[0]?.value;
      if (raw === undefined || raw === null || raw === "") return null;
      const k = String(raw);
      const m = /^(.*-)(\d+)$/.exec(k);
      return m ? `${m[1]}${m[2].padStart(10, "0")}` : k;
    },
  },
  summary: {
    el: "description",
    key: (t) => (typeof t.description === "string" && t.description ? t.description.toLowerCase() : null),
  },
  code: { el: "code", key: (t) => t.code?.coding?.[0]?.code ?? null },
  due: { el: "restriction", key: (t) => sortInstant(t.restriction?.period?.end) },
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
      if (x === null && y === null) continue;
      if (x === null) return 1; // NULLS LAST in both ascending and descending order
      if (y === null) return -1;
      if (x !== y) return (x < y ? -1 : 1) * (p.desc ? -1 : 1);
    }
    const ai = String(a.id),
      bi = String(b.id);
    return ai < bi ? -1 : ai > bi ? 1 : 0;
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
