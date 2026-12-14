// Exhaustive, single-type scans for imports and derived views. HAPI can
// truncate next links even when further offset pages exist. Interactive
// pages with arbitrary ordering and includes use normal FHIR paging.
export class ScanCountMismatch extends Error {}
type Get=(path:string)=>Promise<any>;
export async function* scanPages(path:string,get:Get,parallelism=1){
  const [type,query]=path.split("?");
  const params=new URLSearchParams(query);
  if(!/^[A-Z][A-Za-z]+$/.test(type)||["_include","_revinclude","_offset","_summary"].some(k=>params.has(k)))throw Error("Expected one unpaged resource type");
  const size=Number(params.get("_count")||500);
  if(!Number.isSafeInteger(size)||size<=0)throw Error("Invalid scan page size");
  params.set("_sort","_id");params.set("_count",String(size));
  if(!Number.isInteger(parallelism)||parallelism<1||parallelism>3)throw Error("Invalid scan parallelism");
  const count = async () => {
    const query = new URLSearchParams(params);
    for (const key of ["_offset","_count","_sort","_elements"]) query.delete(key);
    query.set("_summary","count");
    const b=await get(type+"?"+query);
    if(!Number.isSafeInteger(b?.total)||b.total<0)throw Error(type+" scan missing a valid count");
    return b.total as number;
  };
  // A search result's own total may be capped. Only use a separate count
  // for scheduling. Check again after merging the offset windows in order.
  const target=parallelism>1 ? await count() : Infinity;
  const seen=new Set<string>();
  while(seen.size<target){
    const n=Math.min(parallelism,Math.ceil((target-seen.size)/size));
    const bundles=await Promise.all(Array.from({length:n},(_,i)=>{
      params.set("_offset",String(seen.size+i*size));
      return get(type+"?"+params);
    }));
    let short=false;
    for(const b of bundles){
      if(b?.resourceType!=="Bundle")throw Error(type+" scan did not return a Bundle");
      const rows:any[]=(b.entry||[]).map((e:any)=>e.resource);
      for(const r of rows){
        if(r?.resourceType!==type||!r.id||seen.has(r.id))throw Error(type+" scan received a duplicate or unexpected resource");
        seen.add(r.id);
      }
      if(rows.length)yield rows;
      if(rows.length<size)short=true;
    }
    if(short)break;
  }
  const total=await count();
  if(total!==seen.size)throw new ScanCountMismatch(type+" scan saw "+seen.size+" resources, expected "+total);
}
export async function scanAll(path:string,get:Get,parallelism=1){
  const result:any[]=[];
  for await(const rows of scanPages(path,get,parallelism))result.push(...rows);
  return result;
}

// HAPI applies _offset to each database chunk of a Lucene search and can
// count candidates before applying the remaining filters. Use its search
// session instead. Never send a request to a host supplied in a paging link.
export async function* fullTextPages(path:string,get:Get) {
  const type=path.split("?")[0];
  const visited = new Set<string>();
  const seen = new Set<string>();
  while(path){
    if(visited.has(path))throw Error("Repeated full-text paging link");
    visited.add(path);
    const b=await get(path);
    if(b?.resourceType!=="Bundle")throw Error("Invalid full-text result");
    const matches:any[]=[],included:any[]=[];
    for(const e of b.entry??[]){
      const r=e.resource;
      if(e.search?.mode==="include"){included.push(r);continue}
      if(r?.resourceType!==type||!r.id||seen.has(r.id))throw Error("Full-text results changed. Run the search again.");
      seen.add(r.id);matches.push(r);
    }
    const next=b.link?.find((l:any)=>l.relation==="next")?.url;
    yield {matches,included,more:!!next};
    if(!next)break;
    const query=new URL(next,"http://localhost/fhir/").search;
    const controls=new URLSearchParams(query);
    if(!matches.length)throw Error("Invalid full-text paging link");
    if(controls.get("_getpages"))path=query;
    else if(controls.size===1&&controls.get("_cursor"))path=type+query;
    else throw Error("Invalid full-text paging link");
  }
}
