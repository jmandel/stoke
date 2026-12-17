// Invoked by engine-release-pair.sh inside a sealed, disposable network.
// Exercise the two packaged entry points on the same URL, switching only
// while edits are drained. Each build stays paired with its own database.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { servePackage, base, origin } from "./engine-test-worker";
import { join } from "node:path";
import { placementExpectations, verifyServedPlacement } from "./engine-placement-check";
import { requireGeneration } from "../src/engine/generations";
import { persistProjections, projectRevision } from "../src/engine/commit";
import { COMMUNITY, EXT, NS, SYS_ISSUE_KEY, spaceToGroup } from "../src/model";
import { draftComposition, markdownToSections, pageComposition } from "../src/wiki/model";
import { initialize, seed } from "../src/engine/store";
import { verifyIndex } from "../src/engine/archive";
import { backupWorkspace, recoverWorkspace } from "../src/engine/recovery";
import { BinaryFiles } from "../src/engine/blobs";
import { installEvents } from "../src/engine/events";
import { backupRelease5, release5, restoreRelease5, catchUpRelease5 } from "../src/engine/generations/release5";

const [prior, candidate] = process.argv.slice(2);
assert(process.cwd() === "/app" && [prior, candidate].every(s => /^[a-f0-9]{64}$/.test(s)));
const old = (path: string) => import(join("/previous/src/engine", path));
assert.equal((await old("metadata/index.ts")).generation, release5);
const release = { backup: (await old("archive/index.ts")).backup, finish: (await old("recovery/manifest.ts")).finish };

const pepper = crypto.randomUUID();
const address = "postgres://postgres@127.0.0.1:5432/";
const admin = new SQL(address+"postgres");
async function create(build: string) {
  const name = "journey_" + crypto.randomUUID().replaceAll("-", "");
  await admin.unsafe("create database " + name);
  const objects = "/tmp/objects-" + name;
  return { build, db: new SQL(address+name), url: address+name, objects, files: new BinaryFiles(objects) };
}
type Site = Awaited<ReturnType<typeof create>>;
const source = await create(prior), target = await create(candidate), recovered = await create(candidate);
await admin.close();

function serve(site: Site, probe?: () => Promise<void>, build = site.build) {
  return servePackage({ ...site, build }, probe, { previous: build === prior, secret: pepper });
}

const pagePath = "Composition/release-page", draftPath = pagePath + "-draft";
async function api(path: string, status=200, actor="drew", method="GET", body?: any, version?: string) {
  const response = await fetch(base + "/" + path, { method, signal: AbortSignal.timeout(10000), headers: {
    "x-stoke-acting-as":actor, "content-type":"application/fhir+json", accept:"application/fhir+json",
    ...(version && {"if-match": 'W/"' + version + '"'}),
  }, body: body && JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status,status,method + " " + path + " " + response.status + " " + text.slice(0,280));
  return JSON.parse(text);
}
const content = (title: string) => ({title, sections:markdownToSections("Minutes\n\n## Progress\n\n" + title)});
async function visibility(allowed: boolean) {
  for (const [actor, visible] of [["drew",allowed],["sam",false],["guest",true]] as const) {
    const page = await api("Composition/panel-minutes",visible ? 200 : 404,actor);
    const result = await api("Composition?_id=panel-minutes&_total=accurate",200,actor);
    assert.equal(result.total, Number(visible));
    if (visible) assert.equal(page.title,"Panel minutes");
    else assert(!JSON.stringify([page,result]).includes("Panel minutes"));
  }
}
async function checkQueues() {
  const units = ["standards","program"].map(id => ({resourceType:"Organization",id,active:true,name:id}));
  const ref = (url:string,reference:string) => ({url,valueReference:{reference}});
  const groups = units.map(({id}) => ({
    resourceType:"Group",id,type:"practitioner",actual:true,active:true,name:id,
    extension:[ref(COMMUNITY.homeUnit,"Organization/" + id)],
  }));
  const issues = Array.from({length:6},(_,i) => ({
    resourceType:"Task",id:"feedback-"+i,status:"requested",intent:"order",priority:"routine",
    identifier:[{system:SYS_ISSUE_KEY,value:"TEST-"+(i+1)}],description:"Feedback "+i,
    businessStatus:{text:"Open"},code:{text:"Issue"},
    extension:[ref(EXT.issueTracker,"Basic/tracker-test")],
  }));
  const tracker = { resourceType:"Basic",id:"tracker-test",code:{text:"Test tracker"} };
  const initial = [...units, tracker, ...issues].map(resource => ({ scope:"public",resource }));
  const homes = groups.map((resource,i) => ({scope:i ? "restricted" : "public",resource}));
  await seed(recovered.db,[...initial,...homes]);
  const assigned = issues.map((issue,i) => projectRevision({
    ...issue,extension:[...issue.extension,ref(COMMUNITY.responsibleUnit,"Organization/" + units[Number(i===5)].id)]
  },2,"public"));
  await recovered.db.begin(async tx => {
    await requireGeneration(tx,true);
    await persistProjections(tx,assigned.map(item=>({...item,kind:"Task"})));
  });
  const rows = [...units.map(resource => ({scope:"public",resource})), ...homes].map(({scope,resource}) => ({
    key:resource.resourceType+"/"+resource.id, scope, version:1,body:JSON.stringify(resource),
  }));
  const plan = placementExpectations([...rows,...assigned.map(a=>({...a.revision,scope:"public"}))]);
  const publicOrigin = "https://community.invalid";
  await servePackage(recovered,async () => {
    const result = await verifyServedPlacement(plan,base,publicOrigin+"/fhir",2);
    assert.deepEqual(result,{homes:2,hidden:1,assignments:6,pages:4,history:2});
  }, { publicOrigin });
  console.log("Verified paged assignments, issue keys, predecessors and restricted home through the package");
}

// Force a save to be in PostgreSQL at the exact instant the worker is
// signalled. The stream should end before we release the write lock.
async function checkDrain(site: Site) {
  const id = "during-shutdown", page = "Composition/" + id, draft = page + "-draft";
  const resource = pageComposition({id,space:"community",author:"drew",date:"2026-11-02T14:00:00Z", ...content("Initial")});
  const load = site === source ? (await old("store.ts")).seed : seed;
  await load(site.db,[{scope:"public",resource}]);
  const backport = "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition";
  await servePackage(site,async terminate => {
    const subscription = await api("Subscription",201,"drew","POST",{
      resourceType:"Subscription",status:"requested",reason:"Check editor restart",
      criteria:NS+"/SubscriptionTopic/doc-update",
      _criteria:{extension:[{url:backport+"/backport-filter-criteria",valueString:"doc="+draft}]},
      channel:{type:"rest-hook",_type:{extension:[{url:backport+"/backport-channel-type",
        valueCoding:{system:NS+"/CodeSystem/subscription-channel-type",code:"sse"}}]}},
    });
    const stream = await fetch(base + "/$stream?subscription=" + subscription.id,{
      headers:{"x-stoke-acting-as":"drew"}, signal:AbortSignal.timeout(10000)
    });
    assert.equal(stream.status,200);
    const change = draftComposition(await api(page), content("Saved during restart"));
    let exit!: Promise<number>, write!: Promise<any>;
    await site.db.begin(async tx => {
      await tx`lock table revision in share mode`;
      write = api(draft,201,"drew","PUT",change);
      write.catch(() => {}); // observe the result only after releasing the lock
      for (let i=0; ;i++) {
        const [waiting] = await tx`select 1 from pg_locks where relation='revision'::regclass
          and database=(select oid from pg_database where datname=current_database()) and not granted`;
        if (waiting) break;
        assert(i < 150,"Draft write did not reach the locked table");
        await Bun.sleep(20);
      }
      exit = terminate();
      await stream.text();
      const closed = await fetch(origin+"/auth/me",{keepalive:false,signal:AbortSignal.timeout(1000)}).catch(()=>null);
      assert(!closed?.ok,"Draining worker still accepted requests");
    });
    const saved = await write;
    assert.equal(saved.meta.versionId,"1");
    assert.equal(await Promise.race([exit, Bun.sleep(5000).then(()=>-1)]),0,"Worker did not exit cleanly");
  },{countViews:true,previous:site === source});
  await serve(site,async () => {
    const saved = await api(draft);
    assert.equal(saved.meta.versionId,"1");
    assert.equal(saved.title,"Saved during restart");
    assert.equal((await api(page)).title,"Initial");
  });
  console.log("Restart closed the editor stream, drained a blocked draft save and preserved it without publishing");
}

async function run() {
  const legacy = await old("store.ts");
  await legacy.initialize(source.db);
  const members = ["drew","sam"];
  const page = pageComposition({id:"release-page",space:"community",author:"drew",date:"2026-11-02T14:00:00Z", ...content("Initial")});
  const group = spaceToGroup({id:"community", key:"CM", name:"Community", members, trackers:[],description:"",color:"#335599"});
  const people = [...members,"guest","steward"].map(id => ({resourceType:"Practitioner", id, active:true, name:[{text:id}]}));
  const { authorityScope, policyResource } = await old("access/index.ts");
  const committee = { resourceType:"Group", id:"committee", type:"practitioner", actual:true, active:true,
    member:[{entity:{reference:"Practitioner/drew"}}] };
  const policy = policyResource({ scope:"panel", id:"panel-policy", root:"Group/panel",
    readers:[{kind:"group",reference:"Group/committee"},{kind:"person",reference:"Practitioner/guest"}],
    managers:["Practitioner/steward"] });
  const panel = spaceToGroup({id:"panel", key:"PANEL", name:"Panel", members:["guest"], trackers:[],description:"",color:"#335599"});
  const minutes = pageComposition({id:"panel-minutes",space:"panel",author:"guest",date:"2026-11-02T14:00:00Z", ...content("Panel minutes")});
  await legacy.seed(source.db, [
    ...[...people, group, page].map(resource => ({scope:"public", resource})),
    ...[panel, minutes].map(resource => ({scope:"panel", resource})),
    ...[committee, policy].map(resource => ({scope:authorityScope, resource})),
  ]);
  await initialize(target.db);
  await installEvents(target.db);
  const snapshot = async (directory: string) => {
    const {digest} = await backupRelease5(source.db,source.files,directory,release);
    return {directory,digest};
  };
  let first:any, final:any, oldBinary: string;
  const legacyBytes = Buffer.from("Earlier minutes before the upgrade");
  async function checkLegacy() {
    const download = await fetch(base + "/Binary/" + oldBinary + "/_history/1");
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), legacyBytes);
  }
  await serve(source,async () => {
    await visibility(true);
    first = await api(draftPath,201,"drew","PUT",draftComposition(await api(pagePath),content("Draft one")));
    assert.equal(first.meta.versionId,"1");
    oldBinary = (await api("Binary",201,"drew","POST",{
      resourceType:"Binary",contentType:"application/octet-stream",
      securityContext:{reference:pagePath},data:legacyBytes.toString("base64"),
    })).id;
    await checkLegacy();
  });
  const start = await snapshot("/tmp/start");
  await restoreRelease5(target.db,target.files,start.directory,start.digest,base);
  await serve(source,async () => {
    assert.deepEqual(await api(draftPath),first);
    final = await api(draftPath,200,"sam","PUT",draftComposition(await api(pagePath),content("Joint minutes"),first),"1");
    assert.equal(final.meta.versionId,"2");
    await visibility(true);
    const {transaction} = await old("commit.ts");
    await transaction(source.db, {scope:authorityScope, actor:"fixture"}, {
      resourceType:"Bundle",type:"transaction",entry:[{
        request:{method:"PUT",url:"Group/committee",ifMatch:'W/"1"'},
        resource:{...committee,active:false},
      }],
    });
    await visibility(false);
  });
  const stop = await snapshot("/tmp/stop");
  await catchUpRelease5(target.db,target.files,start,stop,base);
  // All changes from the legacy release have been applied. Run the
  // packaged offline conversion before the candidate admits any traffic.
  const migration = Bun.spawnSync([process.execPath,"--no-env-file","scripts/engine-inline-binaries.ts","--apply"],{
    env:{HOME:"/tmp",STOKE_ENGINE_REHEARSAL:target.url,STOKE_ENGINE_OBJECTS:target.objects},
  });
  assert.equal(migration.exitCode,0,migration.stderr.toString());
  assert.deepEqual(JSON.parse(migration.stdout.toString()),{converted:1,bytes:legacyBytes.length});
  await serve(source,undefined,candidate);
  await serve(target,undefined,prior);
  console.log("Rejected both wrong-generation pairings");
  async function read() {
    await checkLegacy();
    await visibility(false);
    assert.deepEqual(await api(draftPath),final);
    assert.equal((await api(pagePath)).meta.versionId,"1");
    const result = await api("Composition?_id=release-page");
    assert.deepEqual(result.entry.map((e:any)=>e.resource.id),["release-page"]);
  }
  await serve(target,read);
  await serve(source,read);
  console.log("Reverted to the drained source with both edits intact");
  const before = await backupWorkspace(target.db, "/tmp/before-publish");
  const bytes = Buffer.from("Decision,Action\r\nApproved,Publish minutes\r\n");
  let binary: string, attachment: any, proof: any;
  await serve(target,async () => {
    await read();
    await api(pagePath + "/$publish",409,"drew","POST",undefined,"1");
    await read();
    const published = await api(pagePath + "/$publish",200,"sam","POST",undefined,"2");
    assert.equal(published.meta.versionId,"2");
    assert.equal(published.title,"Joint minutes");
    assert.deepEqual(published.section,final.section);
    assert.deepEqual(published.author.map((a:any)=>a.reference).sort(),["Practitioner/drew","Practitioner/sam"]);
    proof = await api("Provenance?target=" + pagePath);
    assert.equal(proof.total,1);
    assert.equal(proof.entry[0].resource.target[0].reference,pagePath + "/_history/2");
    const file = await api("Binary",201,"sam","POST",{
      resourceType:"Binary",contentType:"application/octet-stream",
      securityContext:{reference:pagePath},data:bytes.toString("base64"),
    });
    binary = "/fhir/Binary/" + file.id;
    attachment = await api("DocumentReference",201,"sam","POST",{
      resourceType:"DocumentReference",status:"current",context:{related:[{reference:pagePath}]},
      content:[{attachment:{title:"decision.csv",contentType:"text/csv",url:binary}}],
    });
  });
  // From the first successful candidate write a switch to the old copy would
  // lose changes. Only restart the new release and prove its state survived.
  async function checkPublished() {
    await checkLegacy();
    await visibility(false);
    assert.equal((await api(pagePath)).meta.versionId,"2");
    assert.deepEqual((await api(pagePath)).section,final.section);
    assert.deepEqual(await api(draftPath),final);
    assert.equal((await api(pagePath+"/_history/1")).title,"Initial");
    assert.deepEqual(await api(draftPath+"/_history/1"),first);
    assert.deepEqual((await api("Provenance?target=" + pagePath)).entry,proof.entry);
    assert.deepEqual(await api("DocumentReference/" + attachment.id),attachment);
    for (const suffix of ["","/_history/1"]) {
      const response = await fetch(origin + binary + suffix);
      assert.equal(response.status,200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
    }
  }
  await serve(target,checkPublished);
  console.log("Stale review rejected, current review published, history and draft intact after restart");

  const backup = await backupWorkspace(target.db, "/tmp/after-publish");
  assert.equal(backup.objects,0);
  assert.notEqual(backup.digest,before.digest);
  await initialize(recovered.db);
  await installEvents(recovered.db);
  await assert.rejects(recoverWorkspace(recovered.db,"/tmp/before-publish",backup.digest),
    /Workspace manifest checksum mismatch/);
  const restored = await recoverWorkspace(recovered.db,"/tmp/after-publish",backup.digest);
  assert.deepEqual(await verifyIndex(recovered.db),restored.index);
  assert.equal((await backupWorkspace(recovered.db,"/tmp/readback")).digest,backup.digest);
  await serve(recovered,async () => {
    await checkPublished();
    const updated = draftComposition(await api(pagePath),content("After recovery"),final);
    const next = await api(draftPath,200,"drew","PUT",updated,"2");
    assert.equal(next.meta.versionId,"3");
    const published = await api(pagePath + "/$publish",200,"drew","POST",undefined,"3");
    assert.equal(published.meta.versionId,"3");
    assert.equal(published.title,"After recovery");
    assert.equal((await api(pagePath+"/_history/2")).title,"Joint minutes");
    assert.equal((await api("Provenance?target=" + pagePath)).total,2);
    await visibility(false);
  });
  console.log("Recovered the pinned backup into fresh storage, checked access, history, proof and bytes, published version 3");
}
try { await run(); await checkQueues(); await checkDrain(recovered); if (process.env.CHECK_PREVIOUS_DRAIN === "1") await checkDrain(source); } finally { await Promise.all([source.db.close(),target.db.close(),recovered.db.close()]); }
