// Do the Jira mirror's two modes write the same thing? Runs scripts/mirror-jira.ts on a sample of HL7
// Jira issues (every FHIR status, dispositions, duplicates, comments, and a made-up issue whose changelog
// has a reopen and a re-vote) twice against one HAPI: once through the proxy (--mode replay), once
// straight to HAPI (--mode bulk). Compares every Task, record, comment and Provenance (meta, Provenance
// ids and target versions aside), prints a line per issue, and deletes everything it wrote.
//
//   STOKE_IMPORT_SECRET=testimport bun scripts/test-replay.ts --hapi http://localhost:8090/fhir --app http://localhost:8412 --db ~/hobby/fhir-community-search/exports/jira/jira-data-2026-06-08.db
// The app must run with the same STOKE_IMPORT_SECRET on --hapi; scripts/migrate-workflows.ts must have run there.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const HAPI = opt("--hapi")?.replace(/\/$/, ""), APP = opt("--app")?.replace(/\/$/, ""), DB = opt("--db");
const N = Number(opt("--sample") ?? 26);
if (!HAPI || !APP || !DB || !process.env.STOKE_IMPORT_SECRET) { console.error("usage: STOKE_IMPORT_SECRET=… bun scripts/test-replay.ts --hapi <hapi> --app <stoke> --db <jira-data.db> [--sample 20]"); process.exit(2); }
if (/stoke\.exe\.xyz/.test(HAPI + APP)) throw new Error("Never production");

async function fhir(method: string, path: string) {
  const r = await fetch(`${HAPI}/${path}`, { method, headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
  const t = await r.text();
  if (!r.ok && !(method === "DELETE" && (r.status === 404 || r.status === 410))) throw new Error(`${method} ${path} -> ${r.status} ${t.slice(0, 400)}`);
  return t ? JSON.parse(t) : null;
}
const list = async (path: string) => ((await fhir("GET", `${path}${path.includes("?") ? "&" : "?"}_count=1000`))?.entry || []).map((e: any) => e.resource);

// ---------- the sample ----------
const src = new Database(DB, { readonly: true });
const pick = (where: string, n: number) => (src.query(`SELECT key, data FROM issues WHERE key LIKE 'FHIR-%' AND ${where} ORDER BY key DESC LIMIT ${n}`).all() as any[]);
const s = (status: string, extra = "") => `json_extract(data,'$.status') = '${status}'${extra ? ` AND ${extra}` : ""}`;
const rows = [
  ...pick(s("Published", "json_array_length(json_extract(data,'$.comments')) > 1"), 2), ...pick(s("Applied"), 2), ...pick(s("Resolved - change required"), 2),
  ...pick(s("Resolved - No Change", "json_extract(data,'$.resolution') = 'Not Persuasive'"), 2), ...pick(s("Resolved - No Change", "json_extract(data,'$.resolution') = 'Retracted'"), 1),
  ...pick(s("Deferred", "json_extract(data,'$.resolution') = 'Considered for Future Use'"), 1), ...pick(s("Triaged", "json_extract(data,'$.resolution') IS NOT NULL"), 1),
  ...pick(s("Triaged", "json_extract(data,'$.resolution') IS NULL"), 1), ...pick(s("Waiting for Input"), 1), ...pick(s("Submitted"), 1),
  ...pick(s("Published", "json_extract(data,'$.change_category') IS NULL"), 1),
];
// A duplicate whose original is in the sample too.
const dup = (src.query(`SELECT d.key, d.data, o.key AS okey, o.data AS odata FROM issues d JOIN issues o ON o.key = json_extract(d.data,'$.duplicate_of.key') WHERE d.key LIKE 'FHIR-%' AND json_extract(d.data,'$.status') = 'Duplicate' LIMIT 1`).get() as any);
if (dup) rows.push({ key: dup.key, data: dup.data }, { key: dup.okey, data: dup.odata });
// Issues whose Jira change history has backward moves (an export with changelogs): reopened and re-disposed, deferred and brought back, un-applied, a duplicate reopened.
for (const k of (opt("--with") ?? "FHIR-3854,FHIR-8458,FHIR-15136,FHIR-6281,FHIR-20093,FHIR-55151").split(",")) {
  const r = src.query("SELECT key, data FROM issues WHERE key = ?").get(k) as any;
  if (r) rows.unshift(r);
}
const h = (created: string, who: string, items: any[]) => ({ created, author: { name: who, username: who.toLowerCase().replace(/ /g, "") }, items });
const synthetic = {
  key: "FHIR-990010", url: "https://jira.hl7.org/browse/FHIR-990010", project: "FHIR", summary: "Made-up issue: reopened and re-voted", description: "For scripts/test-replay.ts.",
  status: "Resolved - No Change", status_category: "done", resolution: "Not Persuasive", priority: "Medium", issue_type: "Change Request",
  created_at: "2025-01-10T10:00:00.000+0000", updated_at: "2025-05-02T10:00:00.000+0000", resolved_at: "2025-05-01T10:00:00.000+0000",
  reporter: { name: "Replay Test Reporter", username: "replaytestreporter" }, creator: { name: "Replay Test Reporter", username: "replaytestreporter" },
  specification: ["FHIR-core"], work_group: ["oo"], resolution_vote: "Replay Mover/Replay Seconder: 3-5-1", vote_date: "2025-05-01", resolution_description: "Out of scope.",
  comments: [{ author: { name: "Replay Chair", username: "replaychair" }, created_at: "2025-03-15T10:00:00.000+0000", body: "Motion to reopen carried." }],
  changelog: { histories: [
    h("2025-01-12T10:00:00.000+0000", "Replay Chair", [{ field: "status", fromString: "Submitted", toString: "Triaged" }]),
    h("2025-02-01T10:00:00.000+0000", "Replay Chair", [{ field: "status", fromString: "Triaged", toString: "Resolved - change required" }, { field: "resolution", toString: "Persuasive" },
      { field: "Resolution Vote", toString: "Replay Seconder/Replay Mover: 10-0-0" }, { field: "Vote Date", toString: "2025-02-01" }, { field: "Change Category", toString: "Clarification" },
      { field: "Change Impact", toString: "Non-substantive" }, { field: "Resolution Description", toString: "Will clarify." }]),
    h("2025-04-01T10:00:00.000+0000", "Replay Mover", [{ field: "status", fromString: "Resolved - change required", toString: "Triaged" }, { field: "resolution", toString: null }, { field: "Resolution Vote", toString: null }, { field: "Vote Date", toString: null }]),
    h("2025-05-01T10:00:00.000+0000", "Replay Chair", [{ field: "status", fromString: "Triaged", toString: "Resolved - No Change" }, { field: "resolution", toString: "Not Persuasive" },
      { field: "Resolution Vote", toString: "Replay Mover/Replay Seconder: 3-5-1" }, { field: "Vote Date", toString: "2025-05-01" }, { field: "Change Category", toString: null },
      { field: "Change Impact", toString: null }, { field: "Resolution Description", toString: "Out of scope." }]),
  ] },
};
const seen = new Set<string>();
// A restricted issue (a Jira security level): never written, in either mode.
const restrictedDoc = { ...synthetic, key: "FHIR-990011", url: "https://jira.hl7.org/browse/FHIR-990011", summary: "Restricted: must never be mirrored", changelog: undefined, fields: { security: { id: "10000", name: "HL7 Board" } } };
const sample = [...rows.filter((r) => !seen.has(r.key) && seen.add(r.key)).slice(0, N), { key: synthetic.key, data: JSON.stringify(synthetic) }];
const dir = mkdtempSync(join(tmpdir(), "stoke-replay-"));
const dbPath = join(dir, "sample.db");
const out = new Database(dbPath);
out.run("CREATE TABLE issues (key TEXT PRIMARY KEY, data TEXT)");
for (const r of [...sample, { key: restrictedDoc.key, data: JSON.stringify(restrictedDoc) }]) out.run("INSERT INTO issues VALUES (?, ?)", [r.key, r.data]);
out.close();
const keys = sample.map((r) => r.key);
console.log(`sample: ${keys.join(", ")}`);

// ---------- run, collect, clean ----------
const groupsBefore = new Map<string, any>((await list("Group")).map((g: any) => [g.id, g]));
const before = { people: new Set((await list("Practitioner?_elements=id")).map((p: any) => p.id)), groups: new Set(groupsBefore.keys()), tracker: Boolean(await fhir("GET", "Basic/tracker-fhir").catch(() => null)) };
if (before.tracker) throw new Error("Basic/tracker-fhir exists on this HAPI already; use a server without the FHIR mirror");
async function mirror(mode: string) {
  const p = Bun.spawn(["bun", `${import.meta.dir}/mirror-jira.ts`, HAPI!, "--db", dbPath, "--projects", "FHIR", "--mode", mode, "--app", APP!, "--concurrency", "4"], { stdout: "pipe", stderr: "pipe", env: process.env });
  const [o, e] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  if (await p.exited) throw new Error(`mirror-jira --mode ${mode} failed:\n${o}\n${e}`);
  return o;
}
const norm = (r: any) => {
  const x = structuredClone(r);
  delete x.meta;
  if (x.resourceType === "Provenance") { delete x.id; x.target = x.target.map((t: any) => ({ reference: t.reference.replace(/\/_history\/\d+$/, "") })); }
  return x;
};
const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const keyOf = (r: any) => `${r.resourceType}|${r.id ?? `${r.activity?.coding?.[0]?.code}|${r.recorded}|${r.target?.[0]?.reference}`}`;
async function collect() {
  const out = new Map<string, Map<string, any>>();
  for (const k of keys) {
    const id = `jira-${k.toLowerCase()}`;
    const task = await fhir("GET", `Task/${id}`).catch(() => null);
    const rs = task ? [task, ...await list(`QuestionnaireResponse?subject=Task/${id}`), ...await list(`Communication?part-of=Task/${id}`), ...await list(`Provenance?target=Task/${id}`)] : [];
    const comms = rs.filter((r) => r.resourceType === "Communication");
    for (const c of comms) rs.push(...await list(`Provenance?target=Communication/${c.id}`));
    out.set(k, new Map(rs.map((r) => [keyOf(norm(r)), norm(r)])));
  }
  return out;
}
async function clean() {
  for (const k of keys) {
    const id = `jira-${k.toLowerCase()}`;
    const comms = await list(`Communication?part-of=Task/${id}&_elements=id`);
    for (const p of [...await list(`Provenance?target=Task/${id}&_elements=id`), ...(await Promise.all(comms.map((c: any) => list(`Provenance?target=Communication/${c.id}&_elements=id`)))).flat()]) await fhir("DELETE", `Provenance/${p.id}`);
    for (const c of comms) await fhir("DELETE", `Communication/${c.id}`);
    for (const q of await list(`QuestionnaireResponse?subject=Task/${id}&_elements=id`)) await fhir("DELETE", `QuestionnaireResponse/${q.id}`);
  }
  // Tasks link to each other: drop them all, links and all, in one go.
  for (let pass = 0; pass < 3; pass++) for (const k of keys) await fhir("DELETE", `Task/jira-${k.toLowerCase()}`).catch(() => undefined);
  for (const g of (await list("Group?_elements=id")).filter((g: any) => !before.groups.has(g.id))) {
    for (const p of await list(`Provenance?target=Group/${g.id}&_elements=id`)) await fhir("DELETE", `Provenance/${p.id}`);
    await fhir("DELETE", `Group/${g.id}`);
  }
  // Spaces that existed and now list the tracker: back as they were (the mirror's Provenance on them goes).
  for (const [id, old] of groupsBefore) {
    const cur = await fhir("GET", `Group/${id}`).catch(() => null);
    if (!cur || JSON.stringify(cur.extension ?? []) === JSON.stringify(old.extension ?? [])) continue;
    for (const p of await list(`Provenance?target=Group/${id}`)) if (p.agent?.some((a: any) => a.who?.display === "HL7 Jira mirror")) await fhir("DELETE", `Provenance/${p.id}`);
    const { meta: _m, ...rest } = old;
    const r = await fetch(`${HAPI}/Group/${id}`, { method: "PUT", headers: { "content-type": "application/fhir+json" }, body: JSON.stringify(rest) });
    if (!r.ok) throw new Error(`restoring Group/${id}: ${r.status}`);
  }
  for (const p of await list("Provenance?target=Basic/tracker-fhir&_elements=id")) await fhir("DELETE", `Provenance/${p.id}`);
  await fhir("DELETE", "Basic/tracker-fhir");
  for (const pr of (await list("Practitioner?_elements=id")).filter((p: any) => !before.people.has(p.id))) {
    for (const p of await list(`Provenance?target=Practitioner/${pr.id}&_elements=id`)) await fhir("DELETE", `Provenance/${p.id}`);
    await fhir("DELETE", `Practitioner/${pr.id}`);
  }
}

let A: Map<string, Map<string, any>>, B: Map<string, Map<string, any>>;
let checksFailed = 0;
try {
  const t1 = Date.now();
  console.log((await mirror("replay")).split("\n").filter((l) => /excluded|issues in|end state|×|failed|  [A-Z]+-\d+/.test(l)).join("\n"));
  console.log(`replay ${Date.now() - t1} ms`);
  A = await collect();
} finally { await clean(); }
try {
  const t2 = Date.now();
  console.log((await mirror("bulk")).split("\n").filter((l) => /issues in|end state|×/.test(l)).join("\n"));
  console.log(`bulk ${Date.now() - t2} ms`);
  B = await collect();
  await refreshChecks();
  const r = await fetch(`${HAPI}/Task/jira-fhir-990011`, { headers: { "cache-control": "no-cache" } });
  console.log(`${r.status === 404 ? "pass" : "FAIL"} the restricted issue FHIR-990011 was not written (${r.status})`);
  if (r.status !== 404) checksFailed++;
} finally { await clean(); rmSync(dir, { recursive: true, force: true }); }

/** A re-run writes nothing; a Jira change is brought in; an issue changed in Stoke since its import is left alone; the import credential is the importer's only. */
async function refreshChecks() {
  const ok = (cond: boolean, what: string) => { console.log(`${cond ? "pass" : "FAIL"} ${what}`); if (!cond) checksFailed++; };
  ok(/0 issues to write, \d+ unchanged/.test(await mirror("bulk")), "a re-run writes no issue");
  // Someone works on one issue in Stoke; Jira changes it and another.
  const [inStoke, inJira] = [keys[0], keys[1]];
  const id = `jira-${inStoke.toLowerCase()}`;
  const actor = String([...before.people][0]);
  const t = await fhir("GET", `Task/${id}`);
  const put = await fetch(`${APP}/fhir/Task/${id}`, { method: "PUT", headers: { "content-type": "application/fhir+json", "x-stoke-acting-as": actor, "if-match": `W/"${t.meta.versionId}"` }, body: JSON.stringify({ ...t, description: `${t.description} (edited in Stoke)` }) });
  ok(put.ok, `an edit in Stoke by ${actor} (${put.status})`);
  const db = new Database(dbPath);
  for (const k of [inStoke, inJira]) {
    const d = JSON.parse((db.query("SELECT data FROM issues WHERE key = ?").get(k) as any).data);
    d.updated_at = "2026-06-09T10:00:00.000+0000";
    d.comments = [...(d.comments || []), { author: { name: "Replay Chair", username: "replaychair" }, created_at: "2026-06-09T10:00:00.000+0000", body: "A comment made in Jira after the import." }];
    db.run("UPDATE issues SET data = ? WHERE key = ?", [JSON.stringify(d), k]);
  }
  db.close();
  const out = await mirror("bulk");
  ok(/1 issues to write, \d+ unchanged, 1 changed in Stoke since their import/.test(out), "the Jira change is brought in; the issue changed in Stoke is reported and left alone");
  ok(out.includes(`diverged: ${inStoke}:`), `${inStoke} reported as diverged`);
  const comms = await list(`Communication?part-of=Task/jira-${inJira.toLowerCase()}`);
  ok(comms.some((c: any) => c.payload?.[0]?.contentString?.includes("after the import")), `${inJira}: the newer comment arrived`);
  // Issues an earlier mirror version wrote are re-imported in place: the old history goes, nothing is doubled.
  const again = keys.slice(2, 4).map((k) => `jira-${k.toLowerCase()}`);
  const count = async (id: string) => {
    const comms = await list(`Communication?part-of=Task/${id}&_elements=id`);
    const cp = (await Promise.all(comms.map((c: any) => list(`Provenance?target=Communication/${c.id}&_elements=id`)))).flat().length;
    return `${(await list(`QuestionnaireResponse?subject=Task/${id}&_elements=id`)).length}/${(await list(`Provenance?target=Task/${id}&_elements=id`)).length}/${cp}`;
  };
  const before2 = await Promise.all(again.map(count));
  for (const id of again) {
    const t = await fhir("GET", `Task/${id}`);
    for (const e of t.extension) if (e.url?.endsWith("import-source")) for (const x of e.extension) if (x.url === "note") x.valueString = "mirror-jira v1";
    const r = await fetch(`${HAPI}/Task/${id}`, { method: "PUT", headers: { "content-type": "application/fhir+json" }, body: JSON.stringify(t) });
    if (!r.ok) throw new Error(`stamping ${id}: ${r.status}`);
  }
  const out2 = await mirror("bulk");
  ok(/2 issues to write/.test(out2), "issues an earlier mirror version wrote are re-imported");
  const after2 = await Promise.all(again.map(count));
  ok(JSON.stringify(before2) === JSON.stringify(after2), `their records and Provenance are replaced, not doubled (records/Provenance/comment Provenance ${before2.join(", ")} -> ${after2.join(", ")})`);
  // The import credential: X-Stoke-Time and an issue's key are the importer's alone.
  const asUser = await fetch(`${APP}/fhir/Task/${id}`, { method: "PUT", headers: { "content-type": "application/fhir+json", "x-stoke-acting-as": actor, "x-stoke-time": "2020-01-01T00:00:00Z" }, body: "{}" });
  ok(asUser.status === 403, `X-Stoke-Time without the import credential is refused (${asUser.status})`);
  const badSecret = await fetch(`${APP}/fhir/Task/${id}`, { method: "GET", headers: { authorization: "Bearer stoke-import.wrong", "x-stoke-acting-as": actor } });
  ok(badSecret.status === 401, `a wrong import credential is refused (${badSecret.status})`);
  const keyAsUser = await fetch(`${APP}/fhir/Task/$create`, { method: "POST", headers: { "content-type": "application/fhir+json", "x-stoke-acting-as": actor }, body: JSON.stringify({ resourceType: "Parameters", parameter: [{ name: "tracker", valueString: "FHIR" }, { name: "key", valueString: "FHIR-424242" }, { name: "questionnaireResponse", resource: { resourceType: "QuestionnaireResponse", status: "completed", questionnaire: "https://stoke.exe.xyz/fhir/Questionnaire/wf-fhir-feedback-create" } }] }) });
  ok(keyAsUser.status === 403, `giving a new issue its key without the import credential is refused (${keyAsUser.status})`);
}

// ---------- compare ----------
let pass = 0;
for (const k of keys) {
  const a = A!.get(k)!, b = B!.get(k)!;
  const diffs: string[] = [];
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id), y = b.get(id);
    if (!x || !y) { diffs.push(`${id}: only in ${x ? "replay" : "bulk"}`); continue; }
    const sx = JSON.stringify(canon(x)), sy = JSON.stringify(canon(y));
    if (sx !== sy) {
      let i = 0;
      while (sx[i] === sy[i]) i++;
      diffs.push(`${id}: replay …${sx.slice(Math.max(0, i - 60), i + 80)}… bulk …${sy.slice(Math.max(0, i - 60), i + 80)}…`);
    }
  }
  if (!diffs.length) pass++;
  console.log(`${diffs.length ? "FAIL" : "pass"} ${k} (${a.size} resources)${diffs.length ? `\n  ${diffs.slice(0, 4).join("\n  ")}` : ""}`);
}
console.log(`\n${pass} of ${keys.length} issues: replay and bulk wrote the same resources`);
process.exit(pass === keys.length && !checksFailed ? 0 : 1);
