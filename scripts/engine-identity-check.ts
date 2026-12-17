// Only invoked by engine-capacity against its disposable public journey clone.
import assert from "node:assert/strict";
import type { SQL } from "bun";
import { transaction } from "../src/engine/commit";
import { seed } from "../src/engine/store";
import { practitionerToUser } from "../src/model";

export async function identityCheck(db: SQL, workers: string[]) {
  assert.deepEqual(workers, ["http://127.0.0.1:18179", "http://127.0.0.1:18180"]);
  const id = "identity-" + crypto.randomUUID();
  const resource = { resourceType: "Practitioner", id, active: true };
  const url = "Practitioner/" + id;
  const restricted = id + "-private";
  await seed(db, [
    { scope: "public", resource },
    { scope: "load-0", resource: { ...resource, id: restricted } },
  ]);
  async function change(active?: boolean) {
    await transaction(db, { actor: "fixture", scope: "public" }, {
      resourceType: "Bundle", type: "transaction",
      entry: [active === undefined
        ? { request: { url, method: "DELETE" } }
        : { request: { url, method: "PUT" }, resource: { ...resource, active } }],
    });
  }
  let checked = 0;
  async function check(actor: string, path: string, expected: number, init?: RequestInit) {
    for (const origin of workers) {
      const headers = new Headers(init?.headers);
      if (actor) headers.set("x-stoke-acting-as", actor);
      const res = await fetch(origin + "/fhir" + path, { ...init, headers, signal: AbortSignal.timeout(8000) });
      await res.arrayBuffer();
      assert.equal(res.status, expected, [origin, actor, init?.method || "GET", path].join(" "));
      checked++;
    }
  }
  const post = { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "_count=1" };
  const batch = {
    method: "POST", headers: { "Content-Type": "application/fhir+json" },
    body: JSON.stringify({resourceType:"Bundle",type:"batch",entry:[{request:{method:"GET",url:"Basic/load-0"}}]}),
  };
  const clock = { "x-stoke-time": "2025-02-03T00:00:00Z" };
  async function account(actor: string, expected: number) {
    // Same identity crosses native reads, form searches and host routes.
    await check(actor, "/Practitioner/load-reader-0", expected);
    await check(actor, "/Task/_search", expected, post);
    await check(actor, "/Task/$populate?tracker=FHIR&space=FMG", expected);
    await check(actor, "", expected, batch);
    if (expected === 401) {
      await check(actor, "/Practitioner/load-reader-0/_history", expected);
      await check(actor, "/Binary/absent", expected, { method: "HEAD" });
      await check(actor, "/Basic/load-0", expected);
    }
  }
  await check("", "/Practitioner/load-reader-0", 200);
  await check("", "/Basic/load-0", 404);
  await check("load-reader-0", "/Basic/load-0", 200);
  await check("load-reader-1", "/Basic/load-0", 404);
  // The picker is shared. Warm one worker with an authorized reader and
  // the other anonymously. A readable private Practitioner must never
  // become a public account, including on the first fill.
  await check("load-reader-0", "/Practitioner/" + restricted, 200);
  await check("load-reader-1", "/Practitioner/" + restricted, 404);
  const directory = "/Practitioner/$directory";
  // Independent oracle on the disposable, quiescent clone. Compare the
  // complete representation without printing account details on failure.
  const current: {body: string}[] = await db`select v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.kind='Practitioner' and r.scope='public' and not r.deleted order by r.key`;
  const expected = JSON.stringify(current.map(row => JSON.parse(row.body))
    .filter(r => !r.meta?.tag?.some((t: any) => t.system === "urn:stoke:demo" && t.code === "retired"))
    .map(practitionerToUser));
  let tag: string | undefined;
  for (const [i, origin] of workers.entries()) {
    const actors = ["load-reader-0", "", "load-reader-1"];
    if (i) actors.reverse();
    for (const actor of actors) {
      const headers = new Headers();
      if (actor) headers.set("x-stoke-acting-as", actor);
      const r = await fetch(origin + "/fhir" + directory, { headers, signal: AbortSignal.timeout(8000) });
      assert.equal(r.status, 200);
      const accounts = await r.json() as {id: string}[];
      assert(accounts.some(a => a.id === id));
      assert(!accounts.some(a => a.id === restricted));
      assert(JSON.stringify(accounts) === expected, "Account list differs from public current records");
      const validator = r.headers.get("etag");
      assert(validator && (!tag || tag === validator));
      tag = validator;
      checked++;
    }
  }
  assert(tag);
  const conditional = { headers: { "if-none-match": tag } };
  await check(id, directory, 304, conditional);
  await check(id, "/Basic/load-0", 401, { headers: { authorization: "Bearer invalid" } });
  await check(id, "/Task", 403, { headers: clock });
  await check(id, "/Task/_search", 403, { ...post, headers: { ...post.headers, ...clock } });
  for (const actor of ["bad/id", id + "-missing", restricted]) await account(actor, 401);
  await account(id, 200);
  await change(false);
  await check(id, directory, 401, conditional);
  await account(id, 401);
  await change(true);
  await account(id, 200);
  await change();
  await account(id, 401);
  console.log(JSON.stringify({ checked, workers: workers.length }));
}
