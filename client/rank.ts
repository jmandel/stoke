import {pageRoute} from "../src/wiki/urls";
// Recency is measured from source edits, never HAPI ingestion time.
export interface Match {
  title:string; to?:string; date?:string; mine?:boolean; local?:boolean; direct?:boolean;
}
export function rankMatches<T extends Match>(hits:T[],term:string,recent:string[],now=Date.now()){
  const words=term.toLowerCase().trim().split(/\s+/);
  const scored=hits.map(hit=>{
    const title=hit.title.toLowerCase();
    const visit=recent.indexOf(pageRoute(hit.to||""));
    const days=Math.max(0,now-Date.parse(hit.date||""))/86400000;
    const score=(hit.direct?500:0)+(title===term?120:title.includes(term)?85:words.every(w=>title.includes(w))?65:0)
      +(hit.mine?14:0)+(hit.local?8:0)+(visit<0?0:Math.max(5,22-visit))
      +(Number.isFinite(days)?40/(1+days/60):0);
    return {hit,score};
  });
  const seen=new Set<string>();
  return scored.sort((a,b)=>b.score-a.score).flatMap(({hit})=>{
    if(!hit.to||seen.has(pageRoute(hit.to)))return [];
    seen.add(pageRoute(hit.to));return [hit];
  });
}
