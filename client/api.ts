import { actingAsId, workspaceFetch } from "../src/fhir";

export let scopedWorkspace = false;
export let githubEnabled = false;
export let signedPractitioner = "";
export let demoBallots = false;
export let leaderProfiles = false;
// Snapshot profiles predate native PractitionerRole search. A native engine
// alone does not imply the installed catalog supports the role filters.
export let recordedProfileRoles = false;
export let taskFacets = false;
export let nativeIssueFilter = false;
export let searchEngine = "";
let trackerIntake = false;
export function trackerCreateEnabled() {
  return trackerIntake;
}
export let typedElements = false;
export let payloadText = false;
export let serverExcerpts = false;
export let cursorExcerpts = false;
export function supportsCursorExcerpts(headers: Headers) {
  return headers.get("x-stoke-bounded-search") === "3" && headers.get("x-stoke-excerpts") === "1" &&
    headers.get("x-stoke-cursor-excerpts") === "1";
}
export let issueDiscovery = false;
export let boundedSearch = false;
export let windowedSearch = false;
export let previewOffsets = false;

export class ApiError extends Error {
  constructor(public status:number, public data:any) {
    super(data?.issue?.map((i:any)=>i.diagnostics||i.details?.text).filter(Boolean).join(" · ") || data?.error || "Request failed ("+status+")");
  }
}

async function send(method:string,path:string,body?:unknown,headers:Record<string,string>={},signal?:AbortSignal,onRetry?:()=>void){
  const url=new URL(path,location.origin);
  if(url.origin!==location.origin) throw new Error("Only local workspace requests are supported");
  const user=actingAsId();
  const form=body instanceof URLSearchParams;
  let r: Response | undefined;
  const rawPrefetch = (globalThis as any).__stokePrefetch;
  const prefetches = method === "GET" && body == null && Object.keys(headers).length === 0 && rawPrefetch instanceof Map
    ? (rawPrefetch as Map<string, Promise<Response | null>>)
    : undefined;
  const prefetchKey = prefetches ? `${user}\0${url.pathname}${url.search}` : "";
  if (prefetches && prefetches.has(prefetchKey)) {
    const p = prefetches.get(prefetchKey)!;
    prefetches.delete(prefetchKey);
    r = (await p) ?? undefined;
  }
  if (!r) {
    r=await workspaceFetch(url,{method,signal,redirect:"error",headers:{
      accept:path.startsWith("/auth/")?"application/json":"application/fhir+json",
      ...(user?{"x-stoke-acting-as":user}:{}),
      ...(body!=null?{"content-type":form?"application/x-www-form-urlencoded":method==="PATCH"&&Array.isArray(body)?"application/json-patch+json":path.startsWith("/auth/")?"application/json":"application/fhir+json"}:{}),
      ...headers,
    },body:body==null?undefined:form?body.toString():JSON.stringify(body)}, fetch, onRetry);
  }
  if (r.headers.has("x-stoke-engine")) trackerIntake = r.headers.get("x-stoke-tracker-intake") === "1";
  if (r.headers.get("x-stoke-scoped")==="1") scopedWorkspace=true;
  if (r.ok && (url.pathname === "/fhir/Practitioner/$directory" || url.pathname === "/api/shell")) {
    applyDirectoryHeaders(r.headers);
  }
  return r;
}

export function snapshotCapabilities(): Record<string, string> {
  return {
    "x-stoke-github": githubEnabled ? "1" : "",
    "x-stoke-signed-practitioner": signedPractitioner,
    "x-stoke-ballots": demoBallots ? "demo" : "",
    "x-stoke-profile-roles": recordedProfileRoles ? "1" : "",
    "x-stoke-profiles": leaderProfiles ? "1" : "",
    "x-stoke-engine": searchEngine,
    "x-stoke-issue-filter": nativeIssueFilter ? "1" : "",
    "x-stoke-task-facets": taskFacets ? "1" : "",
    "x-stoke-issue-discovery": issueDiscovery ? "1" : "",
    "x-stoke-payload-text": payloadText ? "1" : "",
    "x-stoke-typed-elements": typedElements ? "1" : "",
    "x-stoke-excerpts": serverExcerpts ? "1" : "",
    "x-stoke-cursor-excerpts": cursorExcerpts ? "1" : "",
    "x-stoke-bounded-search": previewOffsets ? "3" : windowedSearch ? "2" : boundedSearch ? "1" : "",
    "x-stoke-scoped": scopedWorkspace ? "1" : "",
    "x-stoke-tracker-intake": trackerIntake ? "1" : "",
  };
}

export function restoreCapabilities(caps?: Record<string, string>) {
  if (!caps) return;
  const h = new Headers();
  for (const [k, v] of Object.entries(caps)) if (v) h.set(k, v);
  if (h.has("x-stoke-engine")) trackerIntake = h.get("x-stoke-tracker-intake") === "1";
  if (h.get("x-stoke-scoped") === "1") scopedWorkspace = true;
  applyDirectoryHeaders(h);
}

// The browser and the native workload driver compile queries from the same
// capability advertisement. A new directory replaces the previous flags.
export function applyDirectoryHeaders(headers: Headers) {
  githubEnabled = headers.get("x-stoke-github") === "1";
  signedPractitioner = githubEnabled ? headers.get("x-stoke-signed-practitioner") || "" : "";
  demoBallots = headers.get("x-stoke-ballots") === "demo";
  recordedProfileRoles = headers.get("x-stoke-profile-roles") === "1";
  leaderProfiles = headers.get("x-stoke-profiles") === "1";
  searchEngine = headers.get("x-stoke-engine") ?? "";
  nativeIssueFilter = headers.get("x-stoke-issue-filter") === "1";
  taskFacets = headers.get("x-stoke-task-facets") === "1";
  issueDiscovery = headers.get("x-stoke-issue-discovery") === "1";
  payloadText = headers.get("x-stoke-payload-text") === "1";
  typedElements = headers.get("x-stoke-typed-elements") === "1";
  serverExcerpts = headers.get("x-stoke-excerpts") === "1";
  const version = headers.get("x-stoke-bounded-search");
  cursorExcerpts = supportsCursorExcerpts(headers);
  previewOffsets = version === "3";
  windowedSearch = previewOffsets || version === "2";
  boundedSearch = windowedSearch || version === "1";
}

async function payload<T>(r:Response):Promise<T>{
  const data=await r.json().catch(()=>null);
  if(!r.ok) throw new ApiError(r.status,data);
  return data;
}
export async function request<T=any>(method:string,path:string,body?:unknown,headers:Record<string,string>={},signal?:AbortSignal):Promise<T>{
  return payload<T>(await send(method,path,body,headers,signal));
}
const fhirPath=(path:string)=>"/fhir/"+path.replace(/^\/?(fhir\/)?/,"");
// Keep validators with the in-memory object they describe. No response
// bodies are retained here, and a denial is never a cache hit.
export async function revalidate<T>(path:string, tag?:string, signal?:AbortSignal){
  const r = await send("GET", fhirPath(path), undefined, tag ? {"If-None-Match":tag} : {}, signal);
  if (r.status === 304 && tag && r.headers.get("etag") === tag) return null;
  return { data: await payload<T>(r), tag: r.headers.get("etag") ?? undefined };
}
export async function read<T=any>(path:string,signal?:AbortSignal,onRetry?:()=>void){
  return payload<T>(await send("GET",fhirPath(path),undefined,{},signal,onRetry));
}
export function write<T=any>(method:string,path:string,body?:unknown,headers:Record<string,string>={}) {
  return request<T>(method,fhirPath(path),body,{Prefer:"return=representation",...headers});
}
// One per composer. After an ambiguous response an unchanged retry is
// the same intent. A changed comment or a new post gets its own key.
export function commentSender(){
  let pending: { json:string; key:string } | undefined;
  return async (body:unknown) => {
    const json = JSON.stringify(body);
    if (pending?.json !== json) pending = {json,key:crypto.randomUUID()};
    const attempt = pending;
    const result = await write("POST","Communication",body,{"Idempotency-Key":attempt.key});
    if (pending === attempt) pending = undefined;
    return result;
  };
}

export async function all<T=any>(path:string,signal?:AbortSignal, onEntry?: (entry:any)=>void):Promise<T[]>{
  return collectPages<T>(path, p => read(p, signal), location.origin, onEntry);
}

export async function collectPages<T=any>(path:string,get:(path:string)=>Promise<any>,origin:string,onEntry?: (entry:any)=>void):Promise<T[]>{
  const out:T[]=[], seen=new Set<string>();
  while(path){
    if(seen.has(path))throw new Error("Repeated FHIR paging link");
    seen.add(path);
    const bundle=await get(path);
    for(const e of bundle.entry??[])if(e.resource && e.search?.mode!=="outcome"){onEntry?.(e);out.push(e.resource)}
    const next=bundle.link?.find((l:any)=>l.relation==="next")?.url;
    if(!next) break;
    const link = new URL(next, origin + "/fhir/");
    path = link.pathname.split("/fhir/").pop()! + link.search;
  }
  return out;
}

// HAPI caches the count on unbounded instance history and can drop the oldest
// versions immediately after a write. A lower bound bypasses that count.
export function instanceHistory(path:string, signal:AbortSignal, count=100) {
  return all(path+"/_history?_since=1970-01-01T00:00:00Z&_count="+count,signal);
}
