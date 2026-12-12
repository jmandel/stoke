// One-off for an existing server: stamp issue-involved on every issue (the `involves` index,
// docs/fhir-design.md "Indexing"), as the proxy now does on each write:
//   - whoever commented on the issue, and whoever a comment @-mentions (Communication sender, recipient);
//   - whoever made a transition (the transition records: QuestionnaireResponse subject = the Task, author);
//   - whoever last changed it (modified-by); with --provenance, everyone who ever changed it (every
//     Provenance agent; 365k Provenances on a mirrored server: slow, so not by default).
// Owner and requester need no stamp (the SearchParameter reads them). Only Tasks whose set grows are
// written, whole, 50 to a transaction with a Provenance, Task.lastModified untouched (a stamp is not a
// change to the issue). Then $reindex of Task and Composition (the new `involves` SearchParameters;
// run conformance.ts first). Reads page by _offset in _id order (HAPI's next links stop after about
// 3,000 results). --dry-run first; re-running changes nothing.
//   bun scripts/backfill-involves.ts <hapi-base> [--dry-run] [--provenance] [--no-reindex]
import { EXT, addInvolved, commentPeople, involvedOf } from "../src/model";

const args = process.argv.slice(2);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run");
if (!HAPI || HAPI.startsWith("--")) { console.error("usage: bun scripts/backfill-involves.ts <hapi-base> [--dry-run] [--provenance] [--no-reindex]"); process.exit(2); }
if (/\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:8080/fhir), not the public proxy");

async function fhir(method: string, path: string, body?: any, extra: Record<string, string> = {}) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
      method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}), ...extra },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text();
    if (r.ok) return t ? JSON.parse(t) : null;
    if (r.status >= 500 && tries < 3) { await Bun.sleep(2000 * (tries + 1)); continue; }
    throw new Error(`${method} ${path.slice(0, 160)} -> ${r.status} ${t.slice(0, 500)}`);
  }
}
/** Every result, a page at a time (callback), by _offset in _id order. */
async function each(path: string, fn: (r: any) => void, label: string) {
  let n = 0;
  for (let offset = 0; ; offset += 1000) {
    const b = await fhir("GET", `${path}&_sort=_id&_count=1000${offset ? `&_offset=${offset}` : ""}`);
    const rs = (b.entry || []).map((e: any) => e.resource);
    rs.forEach(fn);
    n += rs.length;
    if (offset % 10000 === 0 && offset) console.log(`  ${label}: ${n}…`);
    if (rs.length < 1000) { console.log(`  ${label}: ${n}`); return; }
  }
}

const people = new Map<string, Set<string>>();
const add = (taskRef: string | undefined, ids: string[]) => {
  const id = /^Task\/([^/]+)/.exec(taskRef ?? "")?.[1];
  if (!id || !ids.length) return;
  let s = people.get(id);
  if (!s) people.set(id, (s = new Set()));
  for (const x of ids) s.add(x);
};
const practitioner = (ref?: string) => (ref?.startsWith("Practitioner/") ? ref.slice(13).split("/")[0] : undefined);

console.log("Comments (sender, mentioned):");
await each("Communication?_elements=partOf,sender,recipient", (c) => add(c.partOf?.[0]?.reference, commentPeople(c)), "comments");
console.log("Transition records and other responses about an issue (author):");
await each("QuestionnaireResponse?_elements=subject,author", (q) => { const p = practitioner(q.author?.reference); if (p) add(q.subject?.reference, [p]); }, "responses");
if (args.includes("--provenance")) {
  console.log("Provenance (every change, by whom):");
  await each("Provenance?_elements=target,agent", (p) => {
    const who = (p.agent || []).map((a: any) => practitioner(a.who?.reference)).filter(Boolean) as string[];
    for (const t of p.target || []) add(t.reference, who);
  }, "provenance");
}

// Which issues need more people than they have (owner and requester need none: the SearchParameter reads them).
console.log("Issues:");
const todo: string[] = [];
let tasks = 0;
await each("Task?_elements=extension,owner,requester", (t) => {
  tasks++;
  const want = new Set(people.get(t.id) ?? []);
  const last = practitioner(t.extension?.find((e: any) => e.url === EXT.modifiedBy)?.valueReference?.reference);
  if (last) want.add(last);
  for (const r of [t.owner?.reference, t.requester?.reference]) { const p = practitioner(r); if (p) want.delete(p); }
  const have = new Set(involvedOf(t));
  if ([...want].some((x) => !have.has(x))) { todo.push(t.id); people.set(t.id, want); }
  else people.delete(t.id);
}, "issues");
console.log(`${tasks} issues; ${todo.length} ${DRY ? "would get" : "get"} people added to issue-involved`);

if (!DRY) {
  for (let i = 0; i < todo.length; i += 50) {
    const ids = todo.slice(i, i + 50);
    const b = await fhir("GET", `Task?_id=${ids.join(",")}&_count=50`);
    const entry: any[] = [];
    for (const t of (b.entry || []).map((e: any) => e.resource)) {
      const { meta, ...rest } = t;
      if (!addInvolved(rest, [...(people.get(t.id) ?? [])])) continue;
      entry.push({ resource: rest, request: { method: "PUT", url: `Task/${t.id}`, ifMatch: `W/"${meta.versionId}"` } });
    }
    if (!entry.length) continue;
    entry.push({ resource: {
      resourceType: "Provenance", target: entry.map((e) => ({ reference: e.request.url })), recorded: new Date().toISOString(),
      meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
      activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE", display: "revise" }] },
      reason: [{ text: "scripts/backfill-involves.ts: who takes part in the issue (issue-involved), for the involves index" }],
      agent: [{ who: { display: "scripts/backfill-involves.ts" } }],
    }, request: { method: "POST", url: "Provenance" } });
    await fhir("POST", "", { resourceType: "Bundle", type: "transaction", entry });
    if ((i / 50) % 20 === 0 || i + 50 >= todo.length) console.log(`  ${Math.min(i + 50, todo.length)} / ${todo.length}`);
  }
}

if (DRY || args.includes("--no-reindex")) process.exit(0);
for (const type of ["Task", "Composition"]) {
  const job = await fhir("POST", "$reindex", { resourceType: "Parameters", parameter: [{ name: "url", valueString: `${type}?` }] }, { prefer: "respond-async" });
  console.log(`${type} $reindex started`, JSON.stringify(job).match(/_jobId=[\w-]+/)?.[0] ?? "");
}
