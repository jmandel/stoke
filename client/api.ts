import { actingAsId, workspaceFetch } from "../src/fhir";

export let scopedWorkspace = false;
export let taskFacets = false;

export class ApiError extends Error {
  constructor(public status:number, public data:any) {
    super(data?.issue?.map((i:any)=>i.diagnostics||i.details?.text).filter(Boolean).join(" · ") || data?.error || "Request failed ("+status+")");
  }
}

export async function request<T=any>(method:string,path:string,body?:unknown,headers:Record<string,string>={},signal?:AbortSignal):Promise<T>{
  const url=new URL(path,location.origin);
  if(url.origin!==location.origin) throw new Error("Only local workspace requests are supported");
  const user=actingAsId();
  const form=body instanceof URLSearchParams;
  const r=await workspaceFetch(url,{method,signal,redirect:"error",headers:{
    accept:path.startsWith("/auth/")?"application/json":"application/fhir+json",
    ...(user?{"x-stoke-acting-as":user}:{}),
    ...(body!=null?{"content-type":form?"application/x-www-form-urlencoded":path.startsWith("/auth/")?"application/json":"application/fhir+json"}:{}),
    ...headers,
  },body:body==null?undefined:form?body.toString():JSON.stringify(body)});
  if (r.headers.get("x-stoke-scoped")==="1") scopedWorkspace=true;
  if (r.ok && url.pathname === "/fhir/Practitioner/$directory")
    taskFacets = r.headers.get("x-stoke-task-facets") === "1";
  const data=await r.json().catch(()=>null);
  if(!r.ok) throw new ApiError(r.status,data);
  return data;
}
const fhirPath=(path:string)=>"/fhir/"+path.replace(/^\/?(fhir\/)?/,"");
export function read<T=any>(path:string,signal?:AbortSignal){return request<T>("GET",fhirPath(path),undefined,{},signal)}
export function write<T=any>(method:string,path:string,body?:unknown,headers:Record<string,string>={}) {
  return request<T>(method,fhirPath(path),body,{Prefer:"return=representation",...headers});
}
export async function all<T=any>(path:string,signal?:AbortSignal):Promise<T[]>{
  const out:T[]=[], seen=new Set<string>();
  while(path){
    if(seen.has(path))throw new Error("Repeated FHIR paging link");
    seen.add(path);
    const bundle=await read(path,signal);
    for(const e of bundle.entry??[])if(e.resource)out.push(e.resource);
    const next=bundle.link?.find((l:any)=>l.relation==="next")?.url;
    path=next?new URL(next,location.origin+"/fhir/").pathname.split("/fhir/").pop()!+new URL(next,location.origin+"/fhir/").search:"";
  }
  return out;
}

// HAPI caches the count on unbounded instance history and can drop the oldest
// versions immediately after a write. A lower bound bypasses that count.
export function instanceHistory(path:string, signal:AbortSignal, count=100) {
  return all(path+"/_history?_since=1970-01-01T00:00:00Z&_count="+count,signal);
}
