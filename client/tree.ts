import {useEffect} from "react";
import {create} from "zustand";
import {read} from "./api";
import {useWorkspace} from "./workspace";
import type { OutlineRow } from "../src/wiki/outlineServer";
export type Row=OutlineRow;
export function buildTree(rows:Row[]){
  const byId=new Map(rows.filter(p=>!p.template).map(p=>[p.id,p]));
  const children=new Map<string,Row[]>();
  for(const p of byId.values()){
    const id=p.parent && byId.has(p.parent)?p.parent:"";
    if(!children.has(id))children.set(id,[]);
    children.get(id)!.push(p);
  }
  const collator=new Intl.Collator("en",{numeric:true});
  for(const list of children.values())list.sort((a,b)=>(a.order??Infinity)-(b.order??Infinity)||collator.compare(a.title,b.title));
  const path=(id:string)=>{
    const trail:Row[]=[];
    const seen=new Set<string>();
    for(let p=byId.get(id);p&&!seen.has(p.id);p=byId.get(p.parent||"")){trail.unshift(p);seen.add(p.id)}
    return trail;
  };
  const latest=[...byId.values()].sort((a,b)=>(b.date||"").localeCompare(a.date||""));
  const index=latest.map(r=>({r,words:(r.title+" "+(r.labels||[]).join(" ")).toLowerCase()}));
  function search(query:string){
    const terms=query.trim().toLowerCase().split(/\s+/);
    return index.filter(x=>terms.every(term=>x.words.includes(term))).map(x=>x.r);
  }
  return {byId,path,children,latest,search,home:latest.find(r=>r.home),templates:rows.filter(p=>p.template)};
}
export type Tree=ReturnType<typeof buildTree>;
const trees=create<Record<string,Tree|undefined>>(()=>({}));
const fetched=new Map<string,{at:number;revision:number}>();
const loading=new Map<string,Promise<Tree>>();
// Only search an outline the viewer already loaded for this workspace revision.
export function currentOutline(id:string){
  return fetched.get(id)?.revision===useWorkspace.getState().revision?trees.getState()[id]:undefined;
}
export function loadTree(id:string,force=false){
  const loaded=trees.getState()[id];
  const revision=useWorkspace.getState().revision;
  const cached=fetched.get(id);
  if(loaded&&!force&&cached?.revision===revision&&Date.now()-cached.at<15_000)return Promise.resolve(loaded);
  const underway=loading.get(id);if(underway)return underway;
  const next=read<Row[]>("Group/"+id+"/$outline").then(rows=>{
    const tree=buildTree(rows);
    fetched.set(id,{at:Date.now(),revision});
    trees.setState({[id]:tree});
    return tree;
  }).finally(()=>loading.delete(id));
  loading.set(id,next);
  return next;
}
export function useTree(id?:string){
  const revision=useWorkspace(s=>s.revision);
  const tree=trees(s=>s[id||""]);
  useEffect(()=>{if(id)void loadTree(id).catch(()=>{})},[revision,id]);
  return tree;
}
