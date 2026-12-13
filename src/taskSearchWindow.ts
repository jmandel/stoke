import { CS_STATE } from "./model";
import { depsOf, type ReadCache } from "./readCache";

const pageSize = 50, width = 200;
type Stats = { windowsBuilt: number; windowsReused: number; windowsRetried: number };

// Never speculate on a first page. A visit to page two pays for one block
// covering pages 2–5, a visit to page six pays for pages 6–9, and so on.
function plan(path: string) {
  if (!path.startsWith("Task?")) return;
  const q = new URLSearchParams(path.slice(5));
  const offset = Number(q.get("_offset"));
  if (q.size !== 6 || q.get("_count") !== String(pageSize) || q.get("_total") !== "accurate" ||
      !/^-?modified,_id$/.test(q.get("_sort") || "") || !/^Basic\/[A-Za-z0-9.-]{1,64}$/.test(q.get("tracker") || "") ||
      !Number.isSafeInteger(offset) || offset < pageSize || offset % pageSize || offset > 1000000 ||
      q.get("_offset") !== String(offset)) return;
  const status = q.get("business-status") || "";
  if (!status.startsWith(CS_STATE+"|") || !/^[a-zA-Z0-9-]+$/.test(status.slice(CS_STATE.length+1))) return;
  const start = offset - ((offset - pageSize) % width);
  q.set("_count", String(width));
  q.set("_offset", String(start));
  return { path: "Task?" + q, start, index: (offset-start)/pageSize };
}

// Preserve source FHIR JSON bytes, including decimal precision. Only accept
// HAPI's unsigned searchset shape. An unfamiliar layout falls back to HAPI.
function pages(text: string, start: number): string[] | undefined {
  try {
    const b = JSON.parse(text);
    if (b.resourceType !== "Bundle" || b.type !== "searchset" || b.signature || b.text ||
        !Number.isSafeInteger(b.total) || b.total <= start ||
        b.entry?.length !== Math.min(width,b.total-start)) return;
    const self = new URL(b.link.find((l:any)=>l.relation==="self").url);
    if (self.searchParams.get("_count") !== String(width) || self.searchParams.get("_offset") !== String(start)) return;
    const head = /"entry"\s*:\s*\[/.exec(text);
    const end = /\]\s*\}\s*$/.exec(text);
    if (!head || !end) return;
    const entries = text.slice(head.index+head[0].length,end.index).split(/,\s*(?=\{\s*"fullUrl"\s*:)/);
    if (entries.length !== b.entry.length) return;
    const ids = new Set<string>();
    for (const e of b.entry) {
      const id = e.resource?.id;
      if (!e.fullUrl || !id || e.resource.resourceType!=="Task" || ids.has(id) || e.search?.mode!=="match") return;
      ids.add(id);
    }
    delete b.entry;
    self.searchParams.set("_count",String(pageSize));
    function link(relation:string, offset:number) {
      self.searchParams.set("_offset",String(offset));
      return {relation,url:self.href};
    }
    const result:string[]=[];
    for (let i=0; i<entries.length; i+=pageSize) {
      const offset=start+i;
      b.id=crypto.randomUUID();
      b.link=[link("self",offset)];
      if (offset+pageSize<b.total) b.link.push(link("next",offset+pageSize));
      b.link.push(link("previous",offset-pageSize));
      result.push(JSON.stringify(b).slice(0,-1)+',"entry":['+entries.slice(i,i+pageSize).join(",")+"]}");
    }
    return result;
  } catch {
    return;
  }
}

export async function taskSearchWindow(cache: ReadCache, path:string, scope:string,
    load:(path:string)=>Promise<Response>, stats?:Stats):Promise<Response> {
  const p=plan(path);
  if (!p) return load(path);
  const key="task-window\n"+scope+p.path;
  const {value,how}=await cache.get(key,depsOf(p.path)!,async()=>{
    const res=await load(p.path);
    if (res.status!==200 || !/application\/(?:fhir\+)?json\b/i.test(res.headers.get("content-type")||"")) {
      await res.body?.cancel();
      return {status:0, headers:[]};
    }
    const parts=pages(await res.text(),p.start);
    if (!parts) return {status:0,headers:[]};
    const headers=new Headers(res.headers);
    for (const h of ["content-length","etag","content-location","link","last-modified"])headers.delete(h);
    if(stats)stats.windowsBuilt++;
    // JSON cannot contain an unescaped NUL. The read cache bounds compressed
    // bytes, coalesces adjacent requests and invalidates on matching writes.
    return {status:200,headers:[...headers],gz:Bun.gzipSync(parts.join("\0"),{level:1})};
  });
  if(value.gz){
    const result=new TextDecoder().decode(Bun.gunzipSync(value.gz)).split("\0")[p.index];
    if(result){
      if(stats&&how!=="miss")stats.windowsReused++;
      return new Response(result,{headers:value.headers});
    }
  }
  if(stats)stats.windowsRetried++;
  return load(path);
}
