// Extract a bounded public sample for first-comment tests. Read only from
// a disposable lab database. Match the original, independently pinned Task
// versions even after prior capacity runs have added their participants.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { scopedRead } from "../src/engine/store";
import { digest, records, sink } from "./community-resources";
import { involvedOf } from "../src/model";

const publicReader = { actor: "anonymous", epoch: "public", scopes: ["public"] };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const taskCount = 2000;
export const readers = Array.from({ length: 400 }, (_, i) => "Practitioner/load-reader-" + i);

function references(value: any, keys: Set<string>) {
  if (!value || typeof value !== "object") return;
  if (typeof value.reference === "string" && /^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]+(?:\/_history\/[1-9]\d*)?$/.test(value.reference))
    keys.add(value.reference.split("/_history/")[0]);
  for (const field in value) references(value[field], keys);
}

export async function sample(db: SQL, heads: string, pin: string, deck: string, path: string) {
  assert.equal(digest(heads), pin);
  const tasks: string[] = await scopedRead(db, publicReader, async tx =>
    (await tx`select key from resource where kind='Task' and not deleted and key like 'Task/jira-fhir-%'
      order by md5(key) limit 2000`).map((r: any) => r.key));
  assert.equal(tasks.length, taskCount);
  assert.equal(hash(tasks.join("\n")+"\n"), deck, "Sample order or membership changed");
  const wanted = new Set(tasks);
  const original = new Map<string, { version: number; body: string }>();
  const support = new Set(readers);
  for (const row of records(heads)) {
    if (!wanted.has(row.key)) continue;
    assert(!original.has(row.key) && row.scope === "public");
    const task = JSON.parse(row.body);
    assert(!involvedOf(task).some(id => /^load-reader-/.test(id)), "Previously exercised Task");
    original.set(row.key, row);
    references(task, support);
  }
  assert.equal(original.size, tasks.length);
  assert.equal(digest(heads), pin);
  const out = sink(path);
  const owners = [...new Set([...tasks, ...support])];
  let versions = 0, later = 0;
  await scopedRead(db, publicReader, async tx => {
    for (let i=0; i<owners.length; i+=256) {
      const keys = owners.slice(i,i+256);
      const rows = await tx`select r.key,r.scope,r.deleted,r.current_version,v.version,v.body
        from resource r join revision v using(key)
        where r.key in ${tx(keys)} and r.scope='public' and not r.deleted order by r.key,v.version`;
      const seen = new Map<string, number>();
      const complete = new Set<string>();
      for (const row of rows) {
        const source = original.get(row.key);
        if (source && row.version > source.version) { later++; continue; }
        const current_version = source?.version ?? row.current_version;
        assert.equal(row.version, (seen.get(row.key) ?? 0) + 1);
        seen.set(row.key,row.version);
        assert(row.version <= current_version);
        if (row.version === current_version) {
          if (source) assert(hash(row.body) === hash(source.body), "Original Task bytes differ from lab history");
          complete.add(row.key);
        }
        out.add({ ...row, current_version });
        versions++;
      }
      assert(keys.every(k => complete.has(k)), "Missing public reference or incomplete history");
    }
  });
  return { tasks, versions, later, heads: owners.length, sha: out.finish() };
}

if (import.meta.main) {
  process.umask(0o077);
  const [database, heads, pin, deck, path] = process.argv.slice(2);
  assert(/^journey_[a-f0-9]{32}$/.test(database));
  const db = new SQL("postgres://postgres@127.0.0.1:5432/" + database, { max: 1 });
  try {
    const { tasks, ...info } = await sample(db,heads,pin,deck,path);
    console.log(JSON.stringify({ ...info, sample: hash(JSON.stringify(tasks)), count: tasks.length }));
  } finally { await db.close(); }
}
