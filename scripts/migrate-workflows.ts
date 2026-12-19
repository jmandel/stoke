// One-off for an existing server: each tracker's own copy of a workflow becomes a reference to a shared
// workflow and field set (docs/workflows.md). Run after migrate-trackers.ts and conformance.ts.
//
//   bun scripts/migrate-workflows.ts <hapi-base> [--dry-run] [--forms-only]
//   e.g. bun scripts/migrate-workflows.ts http://localhost:8080/fhir --dry-run
//
//  - Writes the shipped workflows with one Questionnaire per transition (a changed form: its next version, the old one retired), and their field sets
//    (src/workflow/templates.ts, hl7.ts): Basic, Connectathon track, FHIR specification feedback, HTA,
//    UTG proposal. A native workflow (Basic, Connectathon track) or form changed in Stoke since is left
//    as it is (reported); the mirrored ones (with a source) are the import's and are rewritten.
//  - Points every tracker not yet on a shared workflow at one: HL7 Jira's FHIR, HTA and UP at theirs; a tracker
//    used by a Connectathon track space at Connectathon track; any other at Basic. A tracker with custom
//    fields of its own (not a mirror) gets a field set made from them (fields-<key>).
//  - Removes the per-tracker copies (tracker-state, -resolution, -type, -field) and the read-only flag.
//  - Keeps every issue valid: its state is matched in the new workflow by code, then by name, then the
//    first state of the same category (Backlog -> To do, In Review -> In progress); its resolution by
//    code, then name, then the first with the same Task.status; Task.status is rewritten to match.
//    Each issue moved gets a Provenance saying from what to what.
// Compared by content (meta and narrative aside): re-running writes nothing.
import {
  CS_KIND, CS_RESOLUTION, CS_STATE, EXT, NS, SYS_SPACE_KEY, basicToFieldSet, basicToTracker, basicToWorkflow, fieldSetToBasic, joinTracker, taskStatusOf, trackerToBasic, workflowToBasic,
  type FieldDef, type FieldSet, type Workflow,
} from "../src/model";
import { spaceKindOf } from "../src/connectathon/model";
import { BASIC, BASIC_FIELDS, CONNECTATHON, type Template } from "../src/workflow/templates";
import { FMG } from "../src/workflow/fmg";
import { jiraTemplates as MIRRORS } from "../src/workflow/jira-projects";
import { stampNarrative } from "../src/narrative";

const args = process.argv.slice(2);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run");
const FORMS_ONLY = args.includes("--forms-only");
const FIELDS_ONLY = args.includes("--field-sets-only");
if (FIELDS_ONLY && FORMS_ONLY) throw Error("Choose either --field-sets-only or --forms-only");
/** Write changed native templates (Basic, Connectathon track) too, as new versions of their forms. */
const UPDATE_TEMPLATES = args.includes("--update-templates");
if (!HAPI || HAPI.startsWith("--")) { console.error("usage: bun scripts/migrate-workflows.ts <hapi-base> [--dry-run] [--forms-only] [--update-templates]"); process.exit(2); }
if (/\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:8080/fhir), not the public proxy");
const ME = "scripts/migrate-workflows.ts";
/** The per-tracker extensions this replaces. */
const OLD = {
  state: `${NS}/StructureDefinition/tracker-state`, resolution: `${NS}/StructureDefinition/tracker-resolution`, type: `${NS}/StructureDefinition/tracker-type`,
  field: `${NS}/StructureDefinition/tracker-field`, readOnly: `${NS}/StructureDefinition/tracker-read-only`,
};

async function fhir(method: string, path: string, body?: any) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
      method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text();
    if (r.ok) return t ? JSON.parse(t) : null;
    if (r.status >= 500 && tries < 3) { await Bun.sleep(2000 * (tries + 1)); continue; }
    throw new Error(`${method} ${path.slice(0, 160)} -> ${r.status} ${t.slice(0, 800)}`);
  }
}
import {scanAll} from "../src/scan";
const all=(path:string)=>scanAll(path,p=>fhir("GET",p));
const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : v;
const same = (a: any, b: any) => JSON.stringify(canon({ ...a, meta: undefined, text: undefined })) === JSON.stringify(canon({ ...b, meta: undefined, text: undefined }));
const ext = (r: any, url: string) => (r.extension || []).find((e: any) => e.url === url);
const part = (e: any, url: string) => (e.extension || []).find((x: any) => x.url === url);
const parts = (e: any, url: string) => (e.extension || []).filter((x: any) => x.url === url);

const t0 = Date.now();
const writes: { resource: any; current?: any; why: string }[] = [];
const notes: string[] = [];

// ---------- the shipped workflows, forms and field sets ----------
// A targeted install leaves all other definitions and data untouched.
const selected = args.find(a => a.startsWith("--template="))?.slice("--template=".length);
const templates: Template[] = [BASIC, CONNECTATHON, ...new Set(Object.values(MIRRORS)), FMG]
  .filter(t => selected == null || selected === t.workflow.key);
if (!templates.length) throw Error("Unknown template " + selected);
const basicsNow = new Map((await all(`Basic?code=${encodeURIComponent(`${CS_KIND}|workflow,${CS_KIND}|field-set,${CS_KIND}|tracker`)}`)).map((b: any) => [b.id, b]));
const fieldSets = new Map<string, FieldSet>();
for (const t of templates) fieldSets.set(t.fieldSet.id, t.fieldSet);
for (const fs of fieldSets.values()) {
  const next = fieldSetToBasic(fs), cur = basicsNow.get(fs.id);
  if (cur && same(next, cur)) continue;
  if (cur && !fs.source && !UPDATE_TEMPLATES) { notes.push(`field set ${fs.name}: differs from the template, left as it is (--update-templates writes it)`); continue; }
  writes.push({ resource: next, current: cur, why: `${cur ? "field set" : "new field set"} ${fs.name}` });
}
for (const t of FIELDS_ONLY ? [] : templates) {
  const next = workflowToBasic(t.workflow), cur = basicsNow.get(t.workflow.id);
  if (cur && !same(next, cur) && !t.workflow.source && !UPDATE_TEMPLATES) notes.push(`workflow ${t.workflow.name}: differs from the template, left as it is (--update-templates writes it)`);
  else if (!cur || !same(next, cur)) writes.push({ resource: next, current: cur, why: `${cur ? "workflow" : "new workflow"} ${t.workflow.name}` });
  for (const q of t.forms) {
    // A form's versions are separate resources with one url (each transition record names url|version):
    // a changed template becomes the next version, and the one before is retired.
    const versions = ((await fhir("GET", `Questionnaire?url=${encodeURIComponent(q.url!)}&_count=100`)).entry?.map((e: any) => e.resource) ?? [])
      .sort((a: any, b: any) => Number(a.version) - Number(b.version));
    const latest = versions.at(-1);
    const content = (x: any) => ({ ...x, id: undefined, version: undefined, status: undefined, meta: undefined, text: undefined });
    if (latest && same(content(q), content(latest)) && latest.status === "active") continue;
    if (latest && !t.workflow.source && !UPDATE_TEMPLATES) { notes.push(`form ${q.title}: differs from the template (${versions.length} version${versions.length === 1 ? "" : "s"}), left as it is; --update-templates writes the template as a new version`); continue; }
    if (!latest) { writes.push({ resource: q, why: `new form ${t.workflow.name}: ${q.title}` }); continue; }
    const n = Number(latest.version) + 1;
    writes.push({ resource: { ...latest, status: "retired" }, current: latest, why: `form ${t.workflow.name}: ${q.title} version ${latest.version} retired` });
    writes.push({ resource: { ...q, id: `${q.id}-v${n}`.slice(0, 64), version: String(n) }, why: `form ${t.workflow.name}: ${q.title} version ${n}` });
  }
}

// ---------- trackers ----------
const groups = await all(`Group?identifier=${encodeURIComponent(SYS_SPACE_KEY + "|")}`);
const trackers = [...basicsNow.values()].filter((b) => b.code?.coding?.some((c: any) => c.system === CS_KIND && c.code === "tracker"));
const usedByTrack = (id: string) => groups.some((g: any) => spaceKindOf(g) === "track" && (g.extension || []).some((e: any) => e.url === EXT.spaceTracker && e.valueReference?.reference === `Basic/${id}`));
interface Plan { tracker: any; template: Template; fieldSet: FieldSet; old: { states: any[]; resolutions: any[] } }
const plans: Plan[] = [];
for (const b of selected || FIELDS_ONLY ? [] : trackers) {
  const rec = basicToTracker(b);
  const key = rec.key;
  const source = ext(b, EXT.trackerSource)?.valueUrl as string | undefined;
  // A tracker already on a shared workflow keeps it, except mirrored trackers
  // whose template switched workflow or field set (e.g. UP/HTA/PSS splitting off HL7_FIELDS).
  if (rec.workflow) {
    const mirrored = source ? MIRRORS[key] : undefined;
    if (mirrored && (rec.workflow !== mirrored.workflow.id || rec.fieldSet !== mirrored.fieldSet.id)) {
      const next = trackerToBasic({ ...rec, workflow: mirrored.workflow.id, fieldSet: mirrored.fieldSet.id });
      if (!same(next, b)) writes.push({ resource: next, current: b, why: `tracker ${key}: workflow ${mirrored.workflow.name}, field set ${mirrored.fieldSet.name}` });
      plans.push({ tracker: next, template: mirrored, fieldSet: mirrored.fieldSet, old: { states: [], resolutions: [] } });
      continue;
    }
    const wfB = basicsNow.get(rec.workflow), fsB = basicsNow.get(rec.fieldSet);
    if (wfB && fsB) { plans.push({ tracker: b, template: { workflow: basicToWorkflow(wfB), forms: [], fieldSet: basicToFieldSet(fsB) }, fieldSet: basicToFieldSet(fsB), old: { states: [], resolutions: [] } }); continue; }
    const t = templates.find((x) => x.workflow.id === rec.workflow);
    if (t) { plans.push({ tracker: b, template: t, fieldSet: t.fieldSet, old: { states: [], resolutions: [] } }); continue; }
  }
  const template = (source && MIRRORS[key]) || (usedByTrack(b.id) ? CONNECTATHON : BASIC);
  // Fields a native tracker defined for itself become its own field set.
  const ownFields: FieldDef[] = (b.extension || []).filter((e: any) => e.url === OLD.field).map((e: any) => ({
    key: part(e, "key")?.valueCode, name: part(e, "name")?.valueString, type: part(e, "type")?.valueCode, multiple: part(e, "multiple")?.valueBoolean === true,
    ...(parts(e, "option").length ? { options: parts(e, "option").map((x: any) => x.valueString) } : {}),
  }));
  let fieldSet = template.fieldSet;
  if (ownFields.length && !source && template !== CONNECTATHON) {
    fieldSet = { id: `fields-${key.toLowerCase()}`, key: key.toLowerCase(), name: `${rec.name} fields`, fields: ownFields };
    const next = fieldSetToBasic(fieldSet), cur = basicsNow.get(fieldSet.id);
    if (!cur || !same(next, cur)) writes.push({ resource: next, current: cur, why: `field set of ${key}: its own fields` });
  }
  const oldStates = (b.extension || []).filter((e: any) => e.url === OLD.state).map((e: any) => ({ code: part(e, "code")?.valueCode, name: part(e, "name")?.valueString, category: part(e, "category")?.valueCode }));
  const oldRes = (b.extension || []).filter((e: any) => e.url === OLD.resolution).map((e: any) => ({ code: part(e, "code")?.valueCode, name: part(e, "name")?.valueString, taskStatus: part(e, "taskStatus")?.valueCode }));
  plans.push({ tracker: b, template, fieldSet, old: { states: oldStates, resolutions: oldRes } });
  const next = trackerToBasic({ ...rec, workflow: template.workflow.id, fieldSet: fieldSet.id });
  if (!same(next, b)) writes.push({ resource: next, current: b, why: `tracker ${key}: workflow ${template.workflow.name}, field set ${fieldSet.name}` });
}

// ---------- issues: states and resolutions valid in the new workflow ----------
const norm = (s?: string) => (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
let moved = 0;
const movedBy = new Map<string, number>();
for (const plan of FORMS_ONLY ? [] : plans) {
  const wf: Workflow = plan.template.workflow;
  const tr = joinTracker({ ...basicToTracker(plan.tracker), workflow: wf.id, fieldSet: plan.fieldSet.id }, wf, plan.fieldSet);
  const stateFor = (code: string) => {
    const old = plan.old.states.find((s) => s.code === code);
    return wf.states.find((s) => s.code === code) ?? wf.states.find((s) => norm(s.name) === norm(old?.name ?? code))
      ?? wf.states.find((s) => s.category === old?.category) ?? wf.states[0];
  };
  const resolutionFor = (code: string | undefined, taskStatus: string) => {
    if (!code) return undefined;
    const old = plan.old.resolutions.find((r) => r.code === code);
    return wf.resolutions.find((r) => r.code === code) ?? wf.resolutions.find((r) => norm(r.name) === norm(old?.name ?? code))
      ?? wf.resolutions.find((r) => r.taskStatus === (old?.taskStatus ?? taskStatus)) ?? wf.resolutions[0];
  };
  const tasks = await all(`Task?tracker=Basic/${plan.tracker.id}`);
  for (const t of tasks) {
    const code = t.businessStatus?.coding?.find((c: any) => c.system === CS_STATE)?.code ?? "";
    const resCode = t.statusReason?.coding?.find((c: any) => c.system === CS_RESOLUTION)?.code;
    const st = stateFor(code);
    const res = resolutionFor(resCode, t.status);
    const next: any = structuredClone(t);
    delete next.meta;
    next.businessStatus = { coding: [{ system: CS_STATE, code: st.code, display: st.name }], text: st.name };
    if (res) next.statusReason = { coding: [{ system: CS_RESOLUTION, code: res.code, display: res.name }], text: res.name }; else delete next.statusReason;
    next.status = taskStatusOf({ status: st.code, resolution: res?.code }, tr);
    if (st.category === "done") next.executionPeriod = { ...(next.executionPeriod ?? {}), end: next.executionPeriod?.end ?? t.lastModified ?? t.meta?.lastUpdated };
    else if (next.executionPeriod?.end) { const { end: _e, ...rest } = next.executionPeriod; next.executionPeriod = rest; }
    if (same(next, t)) continue;
    stampNarrative(next);
    const label = `${code}${resCode ? `/${resCode}` : ""} -> ${st.code}${res ? `/${res.code}` : ""} (${t.status} -> ${next.status})`;
    movedBy.set(`${tr.key}: ${label}`, (movedBy.get(`${tr.key}: ${label}`) ?? 0) + 1);
    writes.push({ resource: next, current: t, why: `${t.identifier?.[0]?.value ?? t.id}: workflow ${wf.name}: ${label}` });
    moved++;
  }
}

// ---------- write ----------
if(FORMS_ONLY)for(let i=writes.length-1;i>=0;i--)if(writes[i].resource.resourceType!=="Questionnaire")writes.splice(i,1);
const kinds = (type: string) => writes.filter((w) => w.resource.resourceType === type).length;
console.log(`read in ${Date.now() - t0} ms; ${DRY ? "would write" : "writing"}: ${kinds("Basic")} workflows, field sets and trackers, ${kinds("Questionnaire")} forms, ${moved} issues`);
for (const w of writes.filter((x) => x.resource.resourceType !== "Task")) console.log(`  ${w.why}`);
for (const [k, n] of [...movedBy].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`  ${n} × ${k}`);
for (const n of notes) console.log(`  note: ${n}`);
if (DRY) process.exit(0);

const provenance = (target: string, why: string) => ({
  resourceType: "Provenance", target: [{ reference: target }], recorded: new Date().toISOString(),
  meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
  activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE", display: "revise" }] },
  reason: [{ text: `${ME}: ${why}` }], agent: [{ who: { display: ME } }],
});
const t1 = Date.now();
// Field sets and workflows, then forms, then trackers (which point at both), then issues.
const rank = (w: any) => w.resource.resourceType === "Task" ? 4 : w.resource.resourceType === "Questionnaire" ? 2 : w.resource.code?.coding?.[0]?.code === "tracker" ? 3 : 1;
writes.sort((a, b) => rank(a) - rank(b));
for (let i = 0; i < writes.length; i += 50) {
  const batch = writes.slice(i, i + 50);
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
  if (i && i % 5000 === 0) console.log(`  ${i} written (${Math.round((Date.now() - t1) / 1000)} s)`);
}
console.log(`wrote ${writes.length} resources in ${Math.round((Date.now() - t1) / 1000)} s`);
