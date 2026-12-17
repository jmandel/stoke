// Offline only. Always copy the numbered rehearsal into a NEW journey DB.
// No option accepts an existing database as a write target.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { randomUUID } from "node:crypto";
import { openTrial, placeInClone } from "./engine-community-trial";
import { placementExpectations, verifyServedPlacement } from "./engine-placement-check";
import { base, servePackage } from "./engine-test-worker";
import { verifyIndex } from "../src/engine/archive";
import { BinaryFiles } from "../src/engine/blobs";
import { verify } from "../src/engine/recovery/manifest";
import { requireGeneration } from "../src/engine/generations";

const log = (stage:string, result:unknown) => console.log(JSON.stringify({ at:new Date(),stage,result }));

async function counts(db:SQL) {
  const [row] = await db`select (select count(*)::int from resource) heads,
    (select count(*)::int from revision) versions, (select count(*)::int from receipt) receipts,
    (select count(*)::int from outbox) events`;
  return {...row};
}

if (import.meta.main) {
  const [source, pin, cut, canonical, build, digest] = process.argv.slice(2);
  assert(process.cwd() === "/app" && /^stoke_rehearsal[0-9]+$/.test(source));
  assert(/^[a-f0-9]{64}$/.test(build) && new URL(canonical).origin + "/fhir" === canonical);
  const inventory = await verify("/verified",{digest});
  const manifest = await Bun.file("/verified/database/manifest.json").json();
  const trial = openTrial("/packet",pin,cut);
  const plan = placementExpectations(trial.rows);
  trial.verify();
  log("expected",{ homes:plan.homes.size, assignments:plan.count });
  const address = "postgres://postgres@127.0.0.1:5432/";
  const name = "journey_" + randomUUID().replaceAll("-","");
  const admin = new SQL(address + "postgres");
  log("copying",name);
  try {
    await admin.unsafe("create database " + name + " template " + source + " strategy file_copy");
  } finally { await admin.close(); }
  const url = address + name;
  const db = new SQL({url,max:1,idleTimeout:0});
  try {
    const [database] = await db`select current_database() as name`;
    assert.equal(database.name,name);
    const objects = "/tmp/objects-" + name;
    const destination = new BinaryFiles(objects);
    // This directory is the verified re-export from the upgraded target.
    // Supply a fresh store for the copy, including historical-only objects.
    const before = await counts(db);
    assert.deepEqual(before,{
      heads:manifest.files.resource.rows, versions:manifest.files.revision.rows,
      receipts:manifest.files.receipt.rows, events:manifest.files.outbox.rows,
    });
    await db.begin(async tx => {
      await requireGeneration(tx,true);
      await destination.protect(tx);
      const copied = await new BinaryFiles("/verified/objects").copyArchiveObjects("/verified/database",destination);
      assert.deepEqual(copied,inventory.objects);
    });
    log("before",before);
    // The input iterator was consumed by the independent expectation pass.
    const fresh = openTrial("/packet",pin,cut);
    const placed = await db.begin(tx => placeInClone(tx,fresh,canonical,log));
    const after = await counts(db);
    assert.deepEqual(after,{...before,heads:before.heads + trial.creates + placed.restored,
      versions:before.versions + placed.written + placed.restored});
    log("committed",{...placed,...after});
    await db.unsafe("analyze resource,revision,indexed_term,index_head,task_listing");
    const checks = await verifyIndex(db,(stage,count) => { if (!(count % 65536)) log(stage,count); });
    assert.equal(checks.heads,after.heads);
    log("verified",checks);
    await servePackage({url,objects,build},async () => {
      const result = await verifyServedPlacement(plan,base,canonical);
      assert.deepEqual(await counts(db),after);
      log("served",result);
    }, {publicOrigin:new URL(canonical).origin});
  } finally { await db.close(); }
}
