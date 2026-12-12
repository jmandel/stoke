// Exhaustive, single-type scans for imports and derived views. HAPI can
// truncate next links even when further offset pages exist. Interactive
// pages with arbitrary ordering and includes use normal FHIR paging.
type Get=(path:string)=>Promise<any>;
export async function* scanPages(path:string,get:Get){
  const [type,query]=path.split("?");
  const params=new URLSearchParams(query);
  if(!/^[A-Z][A-Za-z]+$/.test(type)||["_include","_revinclude","_offset","_summary"].some(k=>params.has(k)))throw Error("Expected one unpaged resource type");
  const size=Number(params.get("_count")||500);
  if(!Number.isSafeInteger(size)||size<=0)throw Error("Invalid scan page size");
  params.set("_sort","_id");params.set("_count",String(size));
  const seen=new Set<string>();
  for(;;){
    params.set("_offset",String(seen.size));
    const b=await get(type+"?"+params);
    if(b?.resourceType!=="Bundle")throw Error(type+" scan did not return a Bundle");
    const rows:any[]=(b.entry||[]).map((e:any)=>e.resource);
    for(const r of rows){
      if(r?.resourceType!==type||!r.id||seen.has(r.id))throw Error(type+" scan received a duplicate or unexpected resource");
      seen.add(r.id);
    }
    if(rows.length)yield rows;
    if(rows.length<size)break;
  }
  params.delete("_offset");params.delete("_count");params.delete("_sort");params.delete("_elements");params.set("_summary","count");
  const count=await get(type+"?"+params);
  if(count?.total!==seen.size)throw Error(type+" scan saw "+seen.size+" resources, expected "+count?.total);
}
export async function scanAll(path:string,get:Get){
  const result:any[]=[];
  for await(const rows of scanPages(path,get))result.push(...rows);
  return result;
}
