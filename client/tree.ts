import {siblingOrder} from "../src/wiki/placement";
import {useEffect} from "react";
import {create} from "zustand";
import {ApiError, revalidate} from "./api";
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
  for(const list of children.values())list.sort(siblingOrder);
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
const fetched = new Map<string, { at: number; revision: number; tag?: string }>();
const loading = new Map<string, { revision: number; promise: Promise<Tree> }>();
useWorkspace.subscribe((current, previous) => {
  if (current.me === previous.me) return;
  fetched.clear();
  loading.clear();
  trees.setState({}, true);
});

// Only search an outline the viewer already loaded for this workspace revision.
export function currentOutline(id: string) {
  return fetched.get(id)?.revision === useWorkspace.getState().revision ? trees.getState()[id] : undefined;
}
export function seedTree(id: string, rows: Row[], rev?: number): Tree {
  const revision = rev ?? useWorkspace.getState().revision;
  const tree = buildTree(rows);
  fetched.set(id, { at: Date.now(), revision });
  trees.setState({ [id]: tree });
  return tree;
}
export function loadTree(id: string, force = false) {
  const loaded = trees.getState()[id];
  const { revision, me } = useWorkspace.getState();
  const cached = fetched.get(id);
  const underway = loading.get(id);
  if (!force && underway?.revision === revision) return underway.promise;
  if (loaded && !force && cached?.revision === revision && Date.now() - cached.at < 15_000) return Promise.resolve(loaded);
  const ssr = !force && !me ? (globalThis as any).__stokeSsr : undefined;
  const ssrOutline =
    ssr?.spaceOutline?.id === id && Array.isArray(ssr.spaceOutline.rows)
      ? (ssr.spaceOutline.rows as Row[])
      : ssr?.spaceHome?.spaceId === id && Array.isArray(ssr.spaceHome.outline)
        ? (ssr.spaceHome.outline as Row[])
        : undefined;
  if (ssrOutline) {
    delete ssr.spaceOutline;
    const tree = buildTree(ssrOutline);
    fetched.set(id, { at: Date.now(), revision });
    trees.setState({ [id]: tree });
    return Promise.resolve(tree);
  }
  const current = () => loading.get(id)?.promise === promise && useWorkspace.getState().me === me;
  const promise: Promise<Tree> = revalidate<Row[]>("Group/" + id + "/$outline", loaded && cached?.tag)
    .then(result => {
      if (!current() || useWorkspace.getState().revision !== revision)
        throw new DOMException("Outline superseded", "AbortError");
      const tree = result ? buildTree(result.data) : loaded!;
      fetched.set(id, { at: Date.now(), revision, tag: result ? result.tag : cached?.tag });
      if (result) trees.setState({ [id]: tree });
      return tree;
    })
    .catch(error => {
      if (current() && error instanceof ApiError && [401,403,404,410].includes(error.status)) {
        fetched.delete(id);
        trees.setState({ [id]: undefined });
      }
      throw error;
    })
    .finally(() => { if (current()) loading.delete(id); });
  loading.set(id, { revision, promise });
  return promise;
}
export function useTree(id?: string, autoFetch = true) {
  const revision = useWorkspace(s => s.revision);
  const tree = trees(s => s[id || ""]);
  useEffect(() => { if (id && autoFetch) void loadTree(id).catch(() => {}); }, [revision, id, autoFetch]);
  return tree;
}
