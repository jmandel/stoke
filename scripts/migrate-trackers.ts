// One-off for an existing server: issues move from "a space's key is their prefix and the space holds
// the counter" to explicit trackers (docs/fhir-design.md, "Trackers and spaces").
//
//   bun scripts/migrate-trackers.ts <hapi-base> [--dry-run]
//   e.g. bun scripts/migrate-trackers.ts http://localhost:8080/fhir --dry-run
//
// Run scripts/conformance.ts first (the tracker, space and field SearchParameters must exist before the
// Tasks are written, so they are indexed as they are written), then this, then conformance.ts again (its
// workflow-state, resolution and issue-type code systems list the trackers' codes).
//
//  - Every key prefix in use becomes a tracker: a Basic (code tracker) with id tracker-<prefix>, identifier
//    the prefix (so no key changes), name = the space's name, Stoke's workflow, resolutions and types, and
//    counter = the larger of the space's old issue-counter and the highest key number in use.
//  - Every space that held issues lists the trackers made from it (space-tracker), and loses its
//    issue-counter. Spaces without issues get no tracker.
//  - Every issue Task gets issue-tracker (its key's prefix) and issue-space (the Group of its old
//    groupIdentifier), and loses groupIdentifier. Its businessStatus moves to the workflow-state code
//    system (same codes); a done issue without a statusReason gets its resolution (done, or wontdo for a
//    cancelled one), so a resolution is always explicit.
//  - Saved filters and live lists in pages that say `project =` say `tracker =` (the old meaning:
//    project was the key prefix, which is what a tracker is now).
//  - The issue-counter StructureDefinition and the workflow-column CodeSystem and ValueSet are deleted.
// Each changed resource is a PUT with If-Match and a Provenance, 25 to a transaction. Compared by content:
// re-running changes nothing.
import { CS_KIND, CS_RESOLUTION, CS_STATE, EXT, NS, PROFILE_TRACKER, SYS_ISSUE_KEY, SYS_SPACE_KEY, SYS_TRACKER_KEY } from "../src/model";
import { CS_WIKI, EXT_PAGE, compositionToPage, fhirSections, markdownToSections, sectionsToMarkdown, withNarrative } from "../src/wiki/model";
import { pageStamper } from "../src/blocks/stamp";

const args = process.argv.slice(2);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run");
if (!HAPI || HAPI.startsWith("--")) { console.error("usage: bun scripts/migrate-trackers.ts <hapi-base> [--dry-run]"); process.exit(2); }
if (/\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:8080/fhir), not the public proxy");
const ME = "scripts/migrate-trackers.ts";
// This migration predates shared workflows (scripts/migrate-workflows.ts, run after it): it writes each
// tracker with its own copy of Stoke's workflow, as trackers were then.
const LEGACY = {
  state: `${NS}/StructureDefinition/tracker-state`, resolution: `${NS}/StructureDefinition/tracker-resolution`, type: `${NS}/StructureDefinition/tracker-type`,
  states: [
    { code: "backlog", name: "Backlog", category: "new", taskStatus: "draft" },
    { code: "todo", name: "To Do", category: "new", taskStatus: "ready", column: "To Do" },
    { code: "inprogress", name: "In Progress", category: "indeterminate", taskStatus: "in-progress", column: "In Progress" },
    { code: "review", name: "In Review", category: "indeterminate", taskStatus: "in-progress", column: "In Review" },
    { code: "done", name: "Done", category: "done", taskStatus: "completed", column: "Done" },
  ] as { code: string; name: string; category: string; taskStatus: string; column?: string }[],
  resolutions: [
    { code: "done", name: "Done", taskStatus: "completed" }, { code: "wontdo", name: "Won't do", taskStatus: "cancelled" },
    { code: "duplicate", name: "Duplicate", taskStatus: "cancelled" }, { code: "cannotreproduce", name: "Cannot reproduce", taskStatus: "cancelled" },
  ],
  types: [["epic", "Epic"], ["story", "Story"], ["task", "Task"], ["bug", "Bug"], ["improvement", "Improvement"], ["subtask", "Sub-task"], ["decision", "Decision"], ["fill-form", "Form request"]],
};
interface Tracker { id: string; key: string; name: string; counter: number; states: typeof LEGACY.states; resolutions: typeof LEGACY.resolutions }
const trackerToBasic = (t: Tracker) => ({
  resourceType: "Basic", id: t.id, meta: { profile: [PROFILE_TRACKER] }, identifier: [{ system: SYS_TRACKER_KEY, value: t.key }],
  code: { coding: [{ system: CS_KIND, code: "tracker" }], text: t.name },
  extension: [
    { url: EXT.trackerCounter, valueInteger: t.counter },
    ...LEGACY.states.map((s) => ({ url: LEGACY.state, extension: [{ url: "code", valueCode: s.code }, { url: "name", valueString: s.name }, { url: "category", valueCode: s.category }, { url: "taskStatus", valueCode: s.taskStatus }, ...(s.column ? [{ url: "column", valueString: s.column }] : [])] })),
    ...LEGACY.resolutions.map((r) => ({ url: LEGACY.resolution, extension: [{ url: "code", valueCode: r.code }, { url: "name", valueString: r.name }, { url: "taskStatus", valueCode: r.taskStatus }] })),
    ...LEGACY.types.map(([code, name]) => ({ url: LEGACY.type, extension: [{ url: "code", valueCode: code }, { url: "name", valueString: name }, ...(code === "fill-form" ? [{ url: "pickable", valueBoolean: false }] : [])] })),
  ],
});
const OLD = { issueCounter: `${NS}/StructureDefinition/issue-counter`, column: `${NS}/CodeSystem/workflow-column` };

async function fhir(method: string, path: string, body?: any, extra: Record<string, string> = {}) {
  const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
    method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}), ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t.slice(0, 800)}`);
  return t ? JSON.parse(t) : null;
}
const read = (path: string) => fhir("GET", path).catch(() => undefined);
async function all(path: string) {
  const out: any[] = [];
  for (let b = await fhir("GET", path); b;) {
    out.push(...(b.entry || []).filter((e: any) => e.search?.mode !== "include").map((e: any) => e.resource));
    const next = b.link?.find((l: any) => l.relation === "next")?.url;
    b = next ? await fhir("GET", next) : null;
  }
  return out;
}
const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : v;
const same = (a: any, b: any) => JSON.stringify(canon({ ...a, meta: undefined, text: undefined })) === JSON.stringify(canon({ ...b, meta: undefined, text: undefined }));

// ---------- read ----------
const t0 = Date.now();
const groups = (await all(`Group?identifier=${encodeURIComponent(SYS_SPACE_KEY + "|")}&_count=500`));
const groupByKey = new Map(groups.map((g: any) => [g.identifier.find((i: any) => i.system === SYS_SPACE_KEY).value as string, g]));
const tasks = (await all(`Task?identifier=${encodeURIComponent(SYS_ISSUE_KEY + "|")}&_count=500`));
const existing = new Map((await all(`Basic?code=${encodeURIComponent(CS_KIND + "|tracker")}&_count=200`)).map((b: any) => [b.id, b]));
console.log(`read ${groups.length} spaces, ${tasks.length} issues, ${existing.size} trackers in ${Date.now() - t0} ms`);

const keyOf = (t: any) => t.identifier.find((i: any) => i.system === SYS_ISSUE_KEY).value as string;
// A key is <prefix>-<n>; a key without a number (an imported epic, IGP-E1) belongs to its space's prefix (the old model's).
const prefixOf = (key: string, t: any) => /^(.+)-\d+$/.exec(key)?.[1] ?? spaceOfTask(t) ?? key.split("-")[0];
const numberOf = (key: string) => Number(/-(\d+)$/.exec(key)?.[1] ?? 0);
const ext = (r: any, url: string) => (r.extension || []).find((e: any) => e.url === url);
const trackerId = (prefix: string) => `tracker-${prefix.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

// ---------- trackers: one per key prefix in use ----------
// The space a prefix came from: the old groupIdentifier of its issues (already-migrated ones: their issue-space).
const spaceOfTask = (t: any) => t.groupIdentifier?.value as string | undefined
  ?? groups.find((g: any) => `Group/${g.id}` === ext(t, EXT.issueSpace)?.valueReference?.reference)?.identifier.find((i: any) => i.system === SYS_SPACE_KEY).value;
const prefixes = new Map<string, { space?: string; max: number }>();
for (const t of tasks) {
  const k = keyOf(t), p = prefixOf(k, t);
  const cur = prefixes.get(p) ?? { space: undefined, max: 0 };
  cur.max = Math.max(cur.max, numberOf(k));
  cur.space ??= t.groupIdentifier?.value === p ? p : spaceOfTask(t);
  prefixes.set(p, cur);
}
const trackers: Tracker[] = [];
for (const [prefix, { space, max }] of prefixes) {
  const g = groupByKey.get(space ?? prefix) ?? groupByKey.get(prefix);
  const id = trackerId(prefix);
  const old = existing.get(id);
  const oldCounter = (b: any) => ext(b ?? {}, EXT.trackerCounter)?.valueInteger ?? 0;
  const counter = Math.max(max, ext(g ?? {}, OLD.issueCounter)?.valueInteger ?? 0, oldCounter(old));
  trackers.push({ id, key: prefix, name: old?.code?.text ?? g?.name ?? prefix, counter, states: LEGACY.states, resolutions: LEGACY.resolutions });
}
const shared = (b: any) => (b?.extension || []).some((e: any) => e.url === EXT.trackerWorkflow);
const trackerByPrefix = new Map(trackers.map((t) => [t.key, t]));

const writes: { resource: any; current?: any; why: string }[] = [];
for (const tr of trackers) {
  const next = trackerToBasic(tr);
  const cur = existing.get(tr.id);
  if (cur && same(next, cur)) continue;
  if (shared(cur)) continue; // already on a shared workflow (migrate-workflows.ts ran): nothing to do here
  writes.push({ resource: next, current: cur, why: cur ? `tracker ${tr.key}: counter ${tr.counter}` : `new tracker ${tr.key} (counter ${tr.counter})` });
}

// ---------- spaces: the trackers they use; no counter ----------
for (const g of groups) {
  const key = g.identifier.find((i: any) => i.system === SYS_SPACE_KEY).value;
  const mine = trackers.filter((t) => (prefixes.get(t.key)?.space ?? t.key) === key).map((t) => `Basic/${t.id}`);
  const listed = (g.extension || []).filter((e: any) => e.url === EXT.spaceTracker).map((e: any) => e.valueReference?.reference);
  const extension = [
    ...(g.extension || []).filter((e: any) => e.url !== OLD.issueCounter && e.url !== EXT.spaceTracker),
    ...[...new Set([...listed, ...mine])].map((reference) => ({ url: EXT.spaceTracker, valueReference: { reference } })),
  ];
  const next = { ...g, extension };
  if (!extension.length) delete next.extension;
  if (same(next, g)) continue;
  writes.push({ resource: next, current: g, why: `space ${key}: ${mine.length ? `uses ${mine.join(", ")}` : "no tracker"}; counter dropped` });
}

// ---------- issues: tracker, space, explicit state system and resolution ----------
const COLUMN_OF_STATUS: Record<string, string> = { draft: "backlog", ready: "todo", "in-progress": "inprogress", completed: "done", cancelled: "done" };
let unknownSpace = 0;
for (const t of tasks) {
  const key = keyOf(t), tr = trackerByPrefix.get(prefixOf(key, t))!;
  if (shared(existing.get(tr.id))) continue;
  const spaceKey = spaceOfTask(t);
  const g = spaceKey ? groupByKey.get(spaceKey) : undefined;
  if (!g) { unknownSpace++; console.warn(`  ${key}: no space ${spaceKey ?? "(none)"}; left as it is`); continue; }
  const next: any = structuredClone(t);
  delete next.groupIdentifier;
  next.extension = [
    { url: EXT.issueTracker, valueReference: { reference: `Basic/${tr.id}` } },
    { url: EXT.issueSpace, valueReference: { reference: `Group/${g.id}` } },
    ...(t.extension || []).filter((e: any) => e.url !== EXT.issueTracker && e.url !== EXT.issueSpace),
  ];
  const old = t.businessStatus?.coding?.find((c: any) => c.system === OLD.column || c.system === CS_STATE);
  const state = old?.code ?? COLUMN_OF_STATUS[t.status] ?? "todo";
  const st = tr.states.find((s) => s.code === state)!;
  next.businessStatus = { coding: [{ system: CS_STATE, code: state, display: st.name }], text: st.name };
  if (!t.code?.coding?.length) next.code = { coding: [{ system: `${NS}/CodeSystem/issue-type`, code: "task", display: "Task" }] };
  if (st.category === "done") {
    const reason = t.statusReason?.coding?.find((c: any) => c.system === CS_RESOLUTION)?.code ?? (t.status === "cancelled" ? "wontdo" : "done");
    const res = tr.resolutions.find((r) => r.code === reason)!;
    next.statusReason = { coding: [{ system: CS_RESOLUTION, code: res.code, display: res.name }], text: res.name };
    next.status = res.taskStatus;
  } else {
    delete next.statusReason;
    next.status = st.taskStatus;
  }
  if (same(next, t)) continue;
  writes.push({ resource: next, current: t, why: `${key}: tracker ${tr.key}, space ${spaceKey}` });
}

// ---------- queries: `project =` -> `tracker =` in saved filters and issue lists ----------
const projectToTracker = (q: string) => q.replace(/\bproject(\s*(?:=|!=|\bin\b|\bnot\s+in\b))/gi, "tracker$1");
for (const b of await all(`Basic?code=${encodeURIComponent(CS_KIND + "|filter")}&_count=200`)) {
  const e = ext(b, EXT.query);
  if (!e?.valueString || projectToTracker(e.valueString) === e.valueString) continue;
  const next = { ...b, extension: b.extension.map((x: any) => (x === e ? { ...x, valueString: projectToTracker(x.valueString) } : x)) };
  writes.push({ resource: next, current: b, why: `saved filter “${b.code?.text}”: project → tracker` });
}
const fences = (md: string) => md
  .replace(/```issues\b[\s\S]*?```/g, (f) => projectToTracker(f))
  .replace(/count\(\s*issues\s+where[^)]*\)/gi, (f) => projectToTracker(f));
const stamp = pageStamper(read);
const comps = await all(`Composition?type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)},${encodeURIComponent(`${CS_WIKI}|wiki-template`)}&_count=200`);
for (const c of comps) {
  const md = sectionsToMarkdown(compositionToPage(c).sections);
  const md2 = fences(md);
  if (md2 === md) continue;
  const { meta: _m, ...rest } = c;
  const next = await stamp(withNarrative({ ...rest, section: fhirSections(markdownToSections(md2)) }), c);
  writes.push({ resource: next, current: c, why: `page “${c.title}”${ext(c, EXT_PAGE.draftOf) ? " (draft)" : ""}: project → tracker in issue lists` });
}

// ---------- write ----------
const kinds = (type: string) => writes.filter((w) => w.resource.resourceType === type).length;
console.log(`${DRY ? "would write" : "writing"}: ${kinds("Basic")} trackers and filters, ${kinds("Group")} spaces, ${kinds("Task")} issues, ${kinds("Composition")} pages${unknownSpace ? `; ${unknownSpace} issues without a space left alone` : ""}`);
for (const w of writes.slice(0, 40)) console.log(`  ${w.why}`);
if (writes.length > 40) console.log(`  … and ${writes.length - 40} more`);
const obsolete = [`StructureDefinition/${OLD.issueCounter.split("/").pop()}`, "CodeSystem/workflow-column", "ValueSet/workflow-column"];
const present = (await Promise.all(obsolete.map(async (p) => ((await read(p))?.id ? p : undefined)))).filter(Boolean) as string[];
if (present.length) console.log(`${DRY ? "would delete" : "deleting"}: ${present.join(", ")}`);
if (DRY) process.exit(0);

const provenance = (target: string, why: string) => ({
  resourceType: "Provenance", target: [{ reference: target }], recorded: new Date().toISOString(),
  meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
  activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE", display: "revise" }] },
  reason: [{ text: `${ME}: ${why}` }],
  agent: [{ who: { display: ME } }],
});
const t1 = Date.now();
// Trackers before the spaces and issues that point at them.
const order = ["Basic", "Group", "Task", "Composition"];
writes.sort((a, b) => order.indexOf(a.resource.resourceType) - order.indexOf(b.resource.resourceType));
for (let i = 0; i < writes.length; i += 25) {
  const batch = writes.slice(i, i + 25);
  await fhir("POST", "", {
    resourceType: "Bundle", type: "transaction",
    entry: batch.flatMap((w) => {
      const ref = `${w.resource.resourceType}/${w.resource.id}`;
      return [
        { resource: w.resource, request: { method: "PUT", url: ref, ...(w.current ? { ifMatch: `W/"${w.current.meta.versionId}"` } : {}) } },
        { resource: provenance(ref, w.why), request: { method: "POST", url: "Provenance" } },
      ];
    }),
  });
}
for (const p of present) await fhir("DELETE", p).then(() => console.log(`deleted ${p}`), (e) => console.warn(`could not delete ${p}: ${e.message}`));
console.log(`wrote ${writes.length} resources in ${Math.round((Date.now() - t1) / 1000)} s`);
