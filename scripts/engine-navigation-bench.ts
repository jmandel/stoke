// Read-only, static local corpus. Exercise the application's search fan-out,
// calendar and common navigation requests with the native public reader.
import { SQL } from "bun";
import { Engine, scopedRead } from "../src/engine/store";
import { scanCurrent, scanAppointments } from "../src/engine/current";
import { calendarService } from "../src/calendar/service";
import { groupToSpace, joinTrackers, practitionerToUser } from "../src/model";
import { compile, requestPath } from "../client/issues/query";
import { statusCounts } from "../client/issues/statusCounts";
import { globalSearch } from "../client/discovery";
import { tree } from "../src/wiki/engineTree";

const url = new URL(process.env.ENGINE_TEST_DB!);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres")
  throw Error("Expected local benchmark database");
const db = new SQL(url.href, { max: 8 });
const grant = { actor:"anonymous", epoch:"public", scopes:["public"] };
const server = Bun.serve({
  hostname:"127.0.0.1", port:0,
  fetch: req => reader.handle(req, grant),
});
const base = server.url.origin;
const reader = new Engine(db, base + "/fhir");
const calendar = calendarService({
  upstream:reader.base, secret:crypto.randomUUID(), demo:true, stable:false,
  principal:async () => ({}), base:() => base,
  scanAppointments:(visit, window) => scanAppointments(db,grant,visit,window),
  provenance:() => { throw Error("Read only"); },
  wrote:() => { throw Error("Read only"); },
});
async function agenda(params: URLSearchParams) {
  const result = await calendar.handle(new Request(base + "/api/calendar?" + params));
  if (!result.ok) throw Error("Agenda HTTP " + result.status);
  return result.json();
}
async function resources(type: string) {
  const rows:any[] = [];
  await scanCurrent(db,grant,type,r => rows.push(r));
  return rows;
}
const get = (path:string) => reader.search(grant,path);
async function report(label:string,run:()=>Promise<unknown>) {
  const times:number[] = [];
  let fingerprint = "";
  for (let i=0; i<4; i++) {
    const start = performance.now();
    const result = await run();
    times.push(Math.round(performance.now()-start));
    const hash = Bun.hash(JSON.stringify(result)).toString(16);
    if (i && hash !== fingerprint) throw Error("Unstable results for " + label);
    fingerprint = hash;
  }
  console.log(JSON.stringify({label,first:times[0],median:times.slice(1).sort((a,b)=>a-b)[1],fingerprint}));
}
try {
  if ((await db`select from resource where scope<>'public' limit 1`).length)
    throw Error("Only use a public fixture");
  const context = {
    me:"",
    spaces:(await resources("Group")).map(groupToSpace).filter(s=>s.key),
    trackers:joinTrackers(await resources("Basic")).trackers,
    users:new Map((await resources("Practitioner")).map(practitionerToUser).map(u=>[u.id,u])),
  };
  if (!context.spaces.some(s=>s.key==="FHIRI") || !context.trackers.length) throw Error("Missing workspace");
  if (process.argv.includes("--workbench")) {
    // Replay the UI compiler with independent readers. Compare exact totals
    // and the ordered versions, keeping failures visible in the same run.
    const filters = {
      open: "done = false",
      tracker: "tracker = FHIR AND done = false",
      workgroup: 'workgroup = "FHIR Infrastructure"',
      combined: 'workgroup = "FHIR Infrastructure" AND tracker = FHIR AND done = false',
    };
    const orders = ["updated DESC","priority","status","created DESC","type","due","summary","key","priority, updated DESC"];
    let errors = 0;
    for (const [label,where] of Object.entries(filters)) {
      let total:number|undefined;
      for (const order of orders) {
        const t = performance.now();
        try {
          const path = requestPath(compile(where+" ORDER BY "+order,context),0,50,false,true);
          const r = await reader.search({...grant,only:[]},path);
          total ??= r.total;
          if (!total || r.total!==total || r.entry.length!==Math.min(total,50)) throw Error("Wrong count "+r.total);
          const ids = r.entry.map(e=>[e.resource.id,e.resource.meta?.versionId]);
          console.log(JSON.stringify({label,order,total,ms:Math.round(performance.now()-t),
            fingerprint:Bun.hash(JSON.stringify(ids)).toString(16)}));
        } catch(e) {
          errors++;
          console.log(JSON.stringify({label,order,ms:Math.round(performance.now()-t),error:String(e).slice(0,120)}));
        }
      }
    }
    if (errors) throw Error(errors+" failed workbench requests");
  }
  const dates = new URLSearchParams({from:"2026-12-14T00:00:00Z",to:"2026-12-28T00:00:00Z"});
  const warming = calendar.warm();
  const ids = async () => (await agenda(dates)).calls.map((r:any)=>r.id).sort();
  const start = performance.now();
  const cold = await ids();
  console.log(JSON.stringify({label:"calendar during startup",first:Math.round(performance.now()-start),dates:cold.length}));
  await warming;
  if (!cold.length || JSON.stringify(cold)!==JSON.stringify(await ids())) throw Error("Cold and warm calendar differ");
  await report("warm calendar",ids);
  await report("FMG pages",async () => JSON.parse(await tree(db,"cf-fmg")).map((r:any)=>r.id).sort());
  for (const [label,path] of Object.entries({
    published:"Composition?type=wiki-page&status=amended,final&category:not=archived&_sort=-date&_count=9&_elements=id,title,subject,date&_total=none&_maxresults=9",
    recent:"Task?_sort=-modified,_id&_count=8&_total=none&_maxresults=8",
    states:"Task?tracker=Basic/tracker-fhir&_summary=count&_facet=business-status",
    status:"Task?_summary=count&_facet=status",
  })) await report(label,async () => {
    const r = await get(path);
    if (!r.total && !r.entry.length) throw Error("Empty " + label);
    return [r.total,r.meta,r.entry.map(e=>e.resource)];
  });
  // Drive the actual status dialog compiler through loopback HTTP. Verify
  // each drill-down against an independent count with the selected state.
  const baldef = context.trackers.find(t => t.key === "BALDEF");
  if (baldef) {
    const http = async (path:string) => {
      const res = await fetch(reader.base + "/" + path);
      if (!res.ok) throw Error("Status counts HTTP " + res.status);
      return res.json();
    };
    const query = "tracker = BALDEF AND done = false ORDER BY updated DESC";
    let counts: Awaited<ReturnType<typeof statusCounts>> = [];
    await report("BALDEF By status", async () => {
      counts = await statusCounts(query,context,baldef.id,true,http);
      return counts;
    });
    const ordinary = await statusCounts(query,context,baldef.id,false,http);
    if (!counts.length || JSON.stringify(counts) !== JSON.stringify(ordinary))
      throw Error("Status counts differ from drill-downs");
    console.log("BALDEF",counts.map(r=>[r.name,r.n]));
  }
  if (context.trackers.some(t=>t.key==="HTA")) {
    await report("two-tracker status counts", async () =>
      statusCounts("tracker = FHIR OR tracker = HTA",context,undefined,true,get));
  }
  for (const q of ["minutes","space:FHIRI minutes","asynchronous","FHIR-60100","SMART"]) {
    const project = (result: Awaited<ReturnType<typeof globalSearch>>) =>
      result.groups.map(g=>[g.kind,g.hits.map(h=>h.to)]);
    const original = await globalSearch(q,new AbortController().signal,context,undefined,{get,agenda});
    if (original.failed.length) throw Error("Incomplete cursor discovery for " + q);
    await report(q, async () => {
      const result = await globalSearch(q,new AbortController().signal,context,undefined,{get,agenda,bounded:true});
      if (result.failed.length || result.invalid || !result.groups.length)
        throw Error("Incomplete discovery for " + q + " " + result.failed.join(","));
      if (JSON.stringify(project(original)) !== JSON.stringify(project(result)))
        throw Error("Preview and cursor discovery disagree for " + q);
      return project(result);
    });
  }
  if (process.argv.includes("--titles")) {
    // Derive inputs and expected destinations from the public corpus. Only
    // log IDs, timings and ordinal ranks. Include punctuation and dates.
    const items = await scopedRead(db,grant,tx=>tx`
      with candidates as (
        select key,value,code,position(',' in value)>0 as comma,
          row_number() over(partition by code,key like 'Task/jira-fhir-%',position(',' in value)>0 order by md5(key)) as n
        from term where ((code='title' and key like 'Composition/%' and value ilike '%minutes%')
          or (code='summary' and (key like 'Task/jira-fhir-%' or (key like 'Task/jira-ballot-%' and value ilike '%FHIR%'))))
          and array_length(regexp_split_to_array(value,'[[:space:]]+'),1) between 7 and 18
      ) select key,value,code,comma from candidates where n<=2 order by n,comma,code`);
    if (items.length!==12) throw Error("Need twelve imported titles");
    let missing = 0;
    for (const {key,value,code,comma} of items) {
      const kind = code==="title" ? "pages" : "issues";
      const tokens = value.trim().split(/\s+/);
      for (const [style,q] of [["paste",value],["fragment",tokens.slice(1,6).join(" ")]]) {
        let first:number|undefined;
        const start = performance.now();
        const rank = (r: Awaited<ReturnType<typeof globalSearch>>) =>
          (r.groups.find(g=>g.kind===kind)?.hits.findIndex(h=>h.title===value) ?? -1)+1;
        const result = await globalSearch(q,new AbortController().signal,context,r=>{
          if (rank(r)) first ??= Math.round(performance.now()-start);
        },{get:path=>reader.search({...grant,only:[]},path),agenda,bounded:true});
        const position = rank(result);
        const shown = result.groups.find(g=>g.kind===kind)?.hits ?? [];
        const allWords = shown.filter(h=>tokens.slice(1,6).every((w:string)=>h.title.toLowerCase().includes(w.toLowerCase()))).length;
        if (style==="paste" && (!position || result.failed.length)) missing++;
        console.log(JSON.stringify({key,style,comma,shown:shown.length,allWords,words:q.split(/\s+/).length,position,first,
          elapsed:Math.round(performance.now()-start),failures:result.failed}));
      }
    }
    if (missing) throw Error(missing+" pasted titles were missing or had incomplete groups");
  }
  if (process.argv.includes("--summary")) {
    // Disable public hit sharing and compare with the full term compiler.
    // Cover both sides of the index probe, including a non-trigram query.
    const lookup = async (path: string) => {
      const result = await reader.search({...grant,only:[]},path);
      return [result.total, result.entry.map(e => [e.resource.id,e.resource.meta.versionId])];
    };
    for (const [kind,field,sort] of [["Task","summary","modified"],["Composition","title","date"]]) {
      const match = (first:string, second:string) => lookup(
        `${kind}?${field}:contains=${first}&${field}:contains=${second}&_sort=-${sort},_id&_count=50&_offset=0&_total=accurate&_maxresults=50`);
      const original = await match("SMART","FHIR");
      if (!original[0]) throw Error("No multi-word matches for "+kind);
      await report(kind+" reversed words",async () => {
        const reversed = await match("FHIR","SMART");
        if (JSON.stringify(original)!==JSON.stringify(reversed)) throw Error("Term order changed results");
        return reversed;
      });
    }
    for (const [term,filters] of [
      ["draft",""], ["SMART",""], ["FHIR",""], ["a",""], ["FHIR","&status:not=completed,cancelled"],
      ["FHIR","&tracker=Basic/tracker-fhir&status:not=completed,cancelled"],
    ]) {
      const path = "Task?summary:contains="+term+filters+
        "&_sort=-modified,_id&_count=50&_offset=0&_total=accurate&_maxresults=50";
      const expected = JSON.stringify(await lookup(path+"&_summary=false"));
      await report("summary "+term+filters,async () => {
        const actual = await lookup(path);
        if (JSON.stringify(actual)!==expected) throw Error("Changed Task summary page: "+term+filters);
        return actual;
      });
    }
  }
  if (process.argv.includes("--burst")) {
    const trackers = ["fhir","hta","cda","ballot"];
    const varied = process.argv.includes("--varied");
    const distinct = varied || process.argv.includes("--distinct");
    let filters = trackers.map(t => "tracker=Basic/tracker-"+t+"&status:not=completed,cancelled");
    if (distinct) {
      // Real, correlated values from the import. Keep the top values to
      // exercise broad and skewed lists even when nobody shares a result.
      const fields = await scopedRead(db,grant,tx => tx`
        with counts as (
          select system,value,count(*) as n from term where key like 'Task/%'
            and code='field' and system in ('https://stoke.exe.xyz/fhir/field/workgroup',
              'https://stoke.exe.xyz/fhir/field/specification')
            and value ~ '^[a-z0-9.-]+$' group by system,value
        )
        select system,value from (
          select *, row_number() over (partition by system order by n desc,value) as rank,
            count(*) over (partition by system) as size from counts
        ) ranked where case when ${varied}
          then rank <= 10 or rank > size-10 or rank between size/2-2 and size/2+2
          else rank <= 25 end order by rank,system`);
      filters = fields.flatMap(({system,value}:{system:string,value:string},i:number) => {
        const field = "field="+encodeURIComponent(system+"|"+value);
        return [field,field+(i%3===0 ? "&tracker=Basic/tracker-fhir" :
          i%3===1 ? "&status:not=completed,cancelled" : "&status=completed")];
      });
      if (new Set(filters).size !== 100) throw Error("Need 25 distinct workgroups and specifications each");
    }
    // The varied burst covers the head, middle and tail of the field
    // distribution. Rotate the sort independently of the filter pairs.
    const sorts = ["-modified", "priority-order", "status-order", "summary", "-authored-on", "due", "identifier"];
    const paths = filters.map((f,i) => "Task?"+f+
      "&_sort="+sorts[varied ? i % sorts.length : 0]+",_id&_count=50&_offset=0&_total=accurate&_maxresults=50");
    const fingerprint = (r:Awaited<ReturnType<typeof get>>) => Bun.hash(JSON.stringify([r.total,r.entry]));
    const expected:bigint[] = [];
    for (const path of paths) expected.push(fingerprint(await get(path)));
    for (const mode of ["normal","churn","independent"]) {
      const instance = new Engine(db,reader.base);
      let running = true, transactions = 0;
      const writer = new SQL(url.href, { max: 1 });
      // Allocating an XID advances the visibility horizon. This exercises
      // invalidation without mutating the fixture or simulating write costs.
      const advance = async () => {
        while (running && mode==="churn") {
          await writer`select pg_current_xact_id()`;
          transactions++;
          await Bun.sleep(100);
        }
      };
      const advancing = advance();
      try {
        const times = await Promise.all(Array.from({length:100},async (_,i) => {
          const j = i % paths.length;
          const then = performance.now();
          const page = await instance.search({...grant,actor:"bench-"+i,...(mode==="independent" ? {only:[]} : {})},paths[j]);
          const elapsed = performance.now()-then;
          if (fingerprint(page)!==expected[j]) throw Error("Changed tracker page " + filters[j]);
          return elapsed;
        }));
        times.sort((a,b)=>a-b);
        console.log(JSON.stringify({label:varied ? "100 varied filters and sorts" : distinct ? "100 distinct filtered lists" : "100 tracker switches", mode, transactions,
          median:Math.round(times[49]),p95:Math.round(times[94])}));
      } finally {
        running = false;
        await advancing;
        await writer.close();
      }
    }
  }
} finally {
  server.stop(true);
  await db.close();
}
