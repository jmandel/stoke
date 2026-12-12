// A direct test of HAPI, independent of the proxy and the offset scanner.
// Run against the dedicated seeded demo with bun scripts/check-paging.ts.
const root="http://127.0.0.1:8196/fhir";
async function readBundle(url:string){
  if(!url.startsWith(root+"/")&&!url.startsWith(root+"?"))throw Error("Unexpected paging origin");
  const response=await fetch(url,{redirect:"error",headers:{accept:"application/fhir+json","cache-control":"no-cache"}});
  if(!response.ok)throw Error("HAPI "+response.status);
  const b=await response.json();
  if(b.resourceType!=="Bundle")throw Error("Expected Bundle");
  return b;
}
for(const type of ["Task","Communication"]){
  const expected=(await readBundle(root+"/"+type+"?_summary=count")).total;
  const ids=new Set<string>();
  let next=root+"/"+type+"?_sort=_id&_count=1000&_elements=id";
  let pages=0;
  while(next){
    const b=await readBundle(next);
    pages++;
    for(const {resource:r} of b.entry??[]){
      if(!r?.id||r.resourceType!==type||ids.has(r.id))throw Error("Duplicate or missing "+type);
      ids.add(r.id);
    }
    next=b.link?.find((l:any)=>l.relation==="next")?.url;
    if(next&&!b.entry?.length)throw Error("Empty intermediate page");
    if(pages%20===0)console.log(type,ids.size,"of",expected);
  }
  console.log(type,pages,"pages",ids.size,"distinct IDs of",expected);
  if(ids.size!==expected||expected<=3000)throw Error("Incomplete "+type+" paging or demo seed");
}
export {};
