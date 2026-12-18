// Isolate authorization cost from resource search. Create and remove our
// own database so policy fixtures can never change a running workspace.
import {append} from "../src/engine/commit";
import {requireGeneration} from "../src/engine/generations";
import {randomBytes} from "node:crypto";
import {installRuntimeRoles} from "../src/engine/roles";
import {installEvents} from "../src/engine/events";
import {SQL} from "bun";
import {initialize,scopedRead,seed} from "../src/engine/store";
import {authorityScope,membershipGroup,policyResource} from "../src/engine/access";
import {viewer} from "../src/engine/service";

const url = new URL(process.env.ENGINE_TEST_DB!);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres")
  throw Error("Expected local benchmark database");
const name = "access_" + crypto.randomUUID().replaceAll("-","");
const admin = new SQL(url.href);
const migration = name+"_owner", reader = name+"_read", workflow = name+"_workflow";
const logins = [migration,reader,workflow];
const connections: SQL[] = [];
let db: SQL, runtime: SQL, baseline: SQL;
const person = (i:number) => "Practitioner/u" + i;
const group = (id:string,ids:number[]) => ({
  resourceType:"Group",id,active:true,actual:true,type:"practitioner",
  member:ids.map(i=>({entity:{reference:person(i)}})),
});
async function measure(label:string, members:boolean) {
  await burst(baseline, "bootstrap "+label, members);
  await burst(runtime, "workflow "+label, members);
}
async function burst(pool:SQL, label:string, members:boolean, extra:string[] = []) {
  const start = performance.now();
  const samples = await Promise.all(Array.from({length:450},async (_,i)=>{
    const then = performance.now();
    const scopes = await scopedRead(pool,tx=>viewer(tx,person(i)),async (_,grant)=>grant.scopes);
    const expected=["public","user:u"+i,"unit-"+(i%50),...extra];
    if (members && i%2===0) expected.push("members");
    if (scopes.sort().join()!==expected.sort().join()) throw Error("Incorrect access for reader "+i);
    return performance.now()-then;
  }));
  samples.sort((a,b)=>a-b);
  console.log({label,elapsed:Math.round(performance.now()-start),median:Math.round(samples[224]),p95:Math.round(samples[427])});
}
try {
  for (const role of logins) {
    const password = randomBytes(24).toString("hex");
    await admin.unsafe("create role " + role + " login noinherit password '" + password + "'");
    if (role !== migration)
      await admin.unsafe("grant engine_reader to " + role + " with inherit false, set true");
    const dsn = new URL(url);
    dsn.pathname = "/" + name;
    dsn.username = role;
    dsn.password = password;
    connections.push(new SQL(dsn.href,{max:8}));
  }
  await admin.unsafe("create database "+name+" owner "+migration);
  [db,,runtime] = connections;
  url.pathname = "/"+name;
  baseline = new SQL(url.href,{max:8});
  connections.push(baseline);
  await initialize(db);
  await installEvents(db);
  await installRuntimeRoles(db,{reader,workflow});
  await seed(db,Array.from({length:450},(_,i)=>({scope:"public",resource:{resourceType:"Practitioner",id:"u"+i,active:true}})));
  for (let i=0;i<=50;i++) {
    const scope = i===50 ? "members" : "unit-"+i;
    const roster = group(scope,Array.from({length:40},(_,n)=>i+n*50));
    await seed(db,[
      {scope,resource:{resourceType:"Basic",id:scope,code:{text:"Scope"}}},
      {scope:authorityScope,resource:policyResource({scope,id:"policy-"+i,root:"Basic/"+scope,
        managers:[person(9001)],readers:i===50?[{kind:"member"}]:[{kind:"group",reference:"Group/"+scope}]})},
      ...(i===50?[]:[{scope:authorityScope,resource:roster}]),
    ]);
  }
  await db`analyze`;
  await measure("50 group policies",false);
  await seed(db,[{scope:authorityScope,resource:group(membershipGroup.split("/")[1],Array.from({length:4000},(_,i)=>i*2))}]);
  await db`analyze`;
  await measure("plus 4,000 members",true);
  await seed(db,Array.from({length:500},(_,i)=>({scope:authorityScope,resource:{
    resourceType:"Basic",id:"unrelated-"+i,code:{coding:[{code:"other"}]},
  }})));
  await db`analyze`;
  await measure("plus 500 unrelated authority records",true);
  // Growth in unrelated policies should not make each user pay for
  // every other team. Preserve exactly the same 450 expected grants.
  for (const n of [200, 1000]) {
    const items = [];
    for (let i = n === 200 ? 50 : 200; i < n; i++) {
      const scope = "extra-" + i;
      items.push(
        {scope,resource:{resourceType:"Basic",id:scope,code:{text:"Scope"}}},
        {scope:authorityScope,resource:policyResource({scope,id:"policy-"+scope,root:"Basic/"+scope,
          managers:[person(9001)],readers:[{kind:"group",reference:"Group/"+scope}]})},
        {scope:authorityScope,resource:group(scope,[10000+i])},
      );
    }
    await seed(db, items, 100);
    await db`analyze`;
    await measure(n+" group policies plus membership",true);
  }
  if (process.argv.includes("--repeat")) {
    for (let round = 1; round <= 5; round++)
      await burst(runtime, "workflow 1000 groups repeat " + round, true);
  }
  // The manager is on every policy. Report this separately from readers
  // whose audience sets stay small as unrelated policies are added.
  await seed(db,[{scope:"public",resource:{resourceType:"Practitioner",id:"u9001",active:true}}]);
  const all = new Set(["public","user:u9001","members",...Array.from({length:1000},(_,i)=>i<50 ? "unit-"+i : "extra-"+i)]);
  const samples = [];
  for (let i=0;i<15;i++) {
    const then = performance.now();
    const scopes = await scopedRead(runtime,tx=>viewer(tx,person(9001)),async (_,grant)=>grant.scopes);
    samples.push(performance.now()-then);
    if (new Set(scopes).size!==all.size || scopes.some(s=>!all.has(s))) throw Error("Incorrect manager access");
  }
  samples.sort((a,b)=>a-b);
  console.log({label:"workflow manager, 1,001 policies, serial",median:Math.round(samples[7]),max:Math.round(samples[14])});
  if (process.argv.includes("--deep")) {
    // Superseded rules once addressed every user. None may survive.
    // Separate successive single commits from batches changing the same key.
    async function revise(i:number, first:number, last:number) {
      const start = performance.now();
      await db.begin(async tx => {
        await requireGeneration(tx,true);
        for (let version=first; version<=last; version++) {
          const scope = "unit-"+i;
          const policy = policyResource({
            scope, id:"policy-"+i, root:"Basic/"+scope, managers:[person(9001)],
            readers:version===last ? [{kind:"group",reference:"Group/"+scope}] : [{kind:"signed-in"}],
          });
          await tx`update resource set current_version=${version} where key=${"Basic/"+policy.id}`;
          await append(tx,policy,version,authorityScope);
        }
      });
      return performance.now()-start;
    }
    const start = performance.now();
    for (let i=0; i<50; i++) await revise(i,2,81);
    console.log({revisions:4000,elapsed:Math.round(performance.now()-start)});
    await db`analyze`;
    await burst(runtime,"workflow after 4,000 superseded policies",true);
    const single = [];
    for (let i=0; i<50; i++) single.push(await revise(i,82,82));
    single.sort((a,b)=>a-b);
    console.log({label:"50 separate commits after 81 versions",median:single[24],p95:single[47]});
    for (const kind of ["cochair","signed-in"] as const) {
      const scopes = Array.from({length:200},(_,i)=>kind+"-"+i);
      await seed(db,scopes.flatMap(scope=>[
        {scope,resource:{resourceType:"Basic",id:scope,code:{text:"Scope"}}},
        {scope:authorityScope,resource:policyResource({
          scope,id:"policy-"+scope,root:"Basic/"+scope,managers:[person(9001)],readers:[{kind}],
        })},
      ]),100);
      await db`analyze`;
      await burst(runtime,"workflow plus 200 "+kind,true,kind==="signed-in" ? scopes : []);
    }
  }
} finally {
  await Promise.all(connections.map(connection=>connection.close()));
  await admin.unsafe("drop database if exists "+name+" with (force)");
  for (const role of logins) await admin.unsafe("drop role if exists " + role);
  await admin.close();
}
