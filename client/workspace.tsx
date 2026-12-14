import {adminGroup, administrators, grantSystem} from "../src/workflow/access";
import {rosterSystem, rosterId, termsOf} from "../src/wiki/membership";
import {pageRoute} from "../src/wiki/urls";
import React from "react";
import { create } from "zustand";
import { all,read,write,ApiError,scopedWorkspace } from "./api";
import { SYS_SPACE_KEY, TRACKERS_QUERY, groupToSpace, joinTrackers, type Space, type User, type Tracker, type FieldSet, type Workflow } from "../src/model";
import { setActingAs, actingAsId } from "../src/fhir";
import { setLiveEnabled,setLiveIdentity } from "../src/live/client";
import { setPresenceIdentity } from "../src/live/presenceClient";
import { preferenceId, pinsOf, pinResource } from "../src/preferenceModel";

type Layer="account"|"create"|"profile"|"navigation"|"spaces"|"help";
interface State{
  me:string; path:string; href:string; spaces:Space[]; trackers:Tracker[]; workflows:Workflow[]; fieldSets:FieldSet[]; users:Map<string,User>;
  loading:boolean; failure:string; revision:number; refresh:()=>void; reload:()=>Promise<void>;
  activeSpace:string; focusSpace:(key:string)=>void;

  pins:string[]; collapsed:boolean;
}
const route=()=>{
  const path=pageRoute(location.pathname);
  return {path,href:path+location.search};
};
export const useWorkspace=create<State>((set,get)=>({
  ...route(), me:localStorage.getItem("stoke.person")||"", spaces:[],users:new Map(),trackers:[],workflows:[],fieldSets:[],
  activeSpace:location.pathname.match(/^\/(?:s|spaces)\/([^/]+)/)?.[1] ?? "",focusSpace:activeSpace=>{if(get().activeSpace!==activeSpace)set({activeSpace})},pins:[],collapsed:false,
  loading:true,failure:"",revision:0, refresh:()=>set(s=>({revision:s.revision+1})),
  async reload(){
    try {
      const [groups,definitions,people]=await Promise.all([
        all("Group?identifier="+encodeURIComponent([SYS_SPACE_KEY,rosterSystem,grantSystem].map(system=>system+"|").join(","))+"&_count=200"),all(TRACKERS_QUERY),read<User[]>("Practitioner/$directory"),
      ]);
      const users=new Map(people.map(u=>[u.id,u]));
      if(scopedWorkspace && users.has(get().me) && actingAsId()!==get().me){
        setActingAs(get().me);
        return get().reload();
      }
      const byId=new Map(groups.map(g=>[g.id,g]));
      const admins=administrators(byId.get(adminGroup));
      const spaces=groups.filter(g=>g.identifier?.some((x:any)=>x.system===SYS_SPACE_KEY)).map(groupToSpace);
      for(const space of spaces){
        const roster=byId.get(rosterId(space.id));
        space.authority={terms:roster?termsOf(roster):[],administrators:admins};
      }
      set({...joinTrackers(definitions),users,spaces:spaces.sort((a,b)=>a.name.localeCompare(b.name)),loading:false,failure:""});
      selectUser(users.has(get().me)?get().me:"");
    } catch(e:any){set({loading:false,failure:e.message})}
  }
}));
export const useChrome=create<{layer?:Layer;notice?:{message:string;kind:string}}>(()=>({}));
export const layer=(layer?:Layer)=>useChrome.setState({layer});
let awaiting:((id:string)=>void)[]=[];
export async function identify():Promise<string>{
  if(useWorkspace.getState().me)return useWorkspace.getState().me;
  layer("account");
  return new Promise(done=>awaiting.push(done));
}
export function dismiss(){
  layer();
  awaiting.splice(0).forEach(done=>done(""));
}
export function selectUser(me:string) {
  if(scopedWorkspace && me!==useWorkspace.getState().me){
    // Reset all in-memory result sets, drafts and directory state together.
    localStorage.setItem("stoke.person",me);
    location.reload();
    return;
  }
  layer(); setActingAs(me);setLiveIdentity(me);setLiveEnabled(true);setPresenceIdentity(me,true);
  localStorage.setItem("stoke.person",me);
  useWorkspace.setState({me,pins:[]});
  awaiting.splice(0).forEach(done=>done(me));
  if(me) void loadPins(me);
}
async function loadPins(me:string){
  try {
    const r=await read("Basic/"+await preferenceId(me));
    if(useWorkspace.getState().me===me)useWorkspace.setState({pins:pinsOf(r)});
    return r;
  }catch(e){if(!(e instanceof ApiError && [404,410].includes(e.status)))throw e}
}
export async function pin(key:string,desired?:boolean) {
  const me=await identify();if(!me)return;
  try{
    const r=await loadPins(me), current=pinsOf(r);
    const present=current.includes(key);
    if(present===desired)return useWorkspace.getState().me===me;
    const pins=present?current.filter(p=>p!==key):[key,...current];
    const id=await preferenceId(me);
    if(useWorkspace.getState().me!==me)return;
    await write("PUT","Basic/"+id,pinResource(id,me,pins),r?{"If-Match":'W/"'+r.meta.versionId+'"'}:{"If-Match":'W/"0"'});
    if(me===useWorkspace.getState().me){useWorkspace.setState({pins});return true}
  }catch(e:any){notify(e.message,"error")}
}
let timer:ReturnType<typeof setTimeout>;
export function notify(message:string,kind:"success"|"error"="success"){
  clearTimeout(timer);useChrome.setState({notice:{message,kind}});
  timer=setTimeout(()=>useChrome.setState({notice:undefined}),4500);
}
function sync(){
  const next=route();
  const previous=useWorkspace.getState().path;
  const currentKey=next.path.match(/^\/s\/([^/]+)/)?.[1];
  dismiss();
  useWorkspace.setState({...next,activeSpace:currentKey || (next.path.startsWith("/pages/")?useWorkspace.getState().activeSpace:"")});
  if(previous!==next.path)window.scrollTo(0,0);
}
window.addEventListener("popstate",sync);
export function go(to:string,replace=false){
  const url=new URL(to,location.href);
  if(url.origin!==location.origin)return;
  if(url.href!==location.href)history[replace?"replaceState":"pushState"](null,"",url);
  sync();
  if(url.hash)requestAnimationFrame(()=>document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView());
}
export function Link({to,onClick,...props}:Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>,"href">&{to:string}) {
  return <a {...props} href={to} onClick={e=>{
    onClick?.(e);
    if(e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||e.button||props.target||!to.startsWith("/"))return;
    e.preventDefault();go(to);
  }}/>;
}
