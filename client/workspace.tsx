import { workspaceCatalog } from "./workspaceCatalog";
import {pageRoute} from "../src/wiki/urls";
import React from "react";
import { create } from "zustand";
import { read,write,ApiError,scopedWorkspace,githubEnabled,signedPractitioner } from "./api";
import { type Space, type User, type Tracker, type FieldSet, type Workflow } from "../src/model";
import { setActingAs, actingAsId } from "../src/fhir";
import { preferenceId, pinsOf, pinResource } from "../src/preferenceModel";

/** Ensure route-specific CSS is loaded during SPA navigation when production serves route-split styles. */
function ensureRouteCss(path: string) {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const map = (globalThis as any).__stokeCss as Record<string, string> | undefined;
  if (!map) return;
  const key = /^\/meetings(?:\/|$)/.test(path)
    ? "meetings"
    : /^\/(?:s\/[^/]+\/)?calendar\/?$/.test(path)
      ? "calendar"
      : /^\/(?:community|directory|people)\/?$/.test(path)
        ? "directory"
        : /^\/(?:s|pages)\//.test(path)
          ? "space"
          : /^\/(?:issues|t|browse)(?:\/|$)/.test(path) || /^\/s\/[^/]+\/issues\/?$/.test(path)
            ? "issues"
            : /^\/(?:forms|responses)(?:\/|$)/.test(path)
              ? "forms"
              : /^\/(?:guide|help)\/?$/.test(path)
                ? "guide"
                : "full";
  const href = map[key] || map.full;
  if (!href) return;
  if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) return;
  // If full stylesheet is already present, every route style is already covered.
  if (map.full && document.querySelector(`link[rel="stylesheet"][href="${map.full}"]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  document.head.appendChild(link);
}

type Layer="account"|"create"|"profile"|"navigation"|"spaces"|"help";
interface State{
  signedIn:boolean; githubEnabled:boolean; demoPicker:boolean;
  me:string; path:string; href:string; spaces:Space[]; trackers:Tracker[]; workflows:Workflow[]; fieldSets:FieldSet[]; users:Map<string,User>;
  loading:boolean; failure:string; revision:number; refresh:()=>void; reload:()=>Promise<void>;
  activeSpace:string; focusSpace:(key:string)=>void;

  pins:string[];
}
const route=()=>{
  const path=pageRoute(location.pathname);
  return {path,href:path+location.search};
};
export const useWorkspace=create<State>((set,get)=>({
  signedIn:false, githubEnabled:false, demoPicker:true,
  ...route(), me:localStorage.getItem("stoke.person")||"", spaces:[],users:new Map(),trackers:[],workflows:[],fieldSets:[],
  activeSpace:location.pathname.match(/^\/(?:s|spaces)\/([^/]+)/)?.[1] ?? "",focusSpace:activeSpace=>{if(get().activeSpace!==activeSpace)set({activeSpace})},pins:[],
  loading:true,failure:"",revision:0, refresh:()=>set(s=>({revision:s.revision+1})),
  async reload(){
    // Scope all three boot reads to the saved identity from the first request.
    // The server validates this claim, including on a conditional GET.
    const restoring = get().loading && !actingAsId() && get().me;
    if(restoring && /^[a-zA-Z0-9.-]{1,64}$/.test(restoring))setActingAs(restoring);
    try {
      const catalog = await workspaceCatalog(read, location.origin);
      const {users} = catalog;
      // The server resolves the signed account ahead of any saved picker
      // selection. All catalog reads use that same browser session.
      const signedIn = !!signedPractitioner;
      const me = signedPractitioner || (users.has(get().me) ? get().me : "");
      if (signedIn || !me) localStorage.removeItem("stoke.person");
      if (scopedWorkspace && !signedIn && me && actingAsId() !== me) {
        setActingAs(me);
        return get().reload();
      }
      if (!get().loading && (signedIn !== get().signedIn || me !== get().me)) {
        location.reload();
        return;
      }
      setActingAs(signedIn ? "" : me);
      set({...catalog,me,signedIn,githubEnabled,demoPicker:!signedIn,loading:false,failure:""});
      activate(me);
    } catch(e:any){
      if(restoring && get().me===restoring && e instanceof ApiError && e.status===401){
        // The chosen account no longer exists. Retry anonymously once.
        setActingAs("");
        set({me:""});
        localStorage.removeItem("stoke.person");
        return get().reload();
      }
      set({loading:false,failure:e.message});
    }
  }
}));
export const useChrome=create<{layer?:Layer;notice?:{message:string;kind:string}}>(()=>({}));
export const layer=(layer?:Layer)=>useChrome.setState({layer});
type AccountRequest = {done:(id:string)=>void; beforeChoose?:(demoId:string|null)=>boolean};
const awaiting:AccountRequest[]=[];
export function identify(){return chooseAccount()}
export async function chooseAccount(beforeChoose?:AccountRequest["beforeChoose"]):Promise<string>{
  if(useWorkspace.getState().me)return useWorkspace.getState().me;
  layer("account");
  return new Promise(done=>awaiting.push({done,beforeChoose}));
}
// Scoped selection reloads the app before identify() can resolve. Let the
// requesting editor preserve anonymous work or veto the change. null = GitHub.
export function prepareAccount(demoId:string|null){
  if(awaiting.every(r=>r.beforeChoose?.(demoId)!==false))return true;
  dismiss();
  return false;
}
export function dismiss(){
  layer();
  awaiting.splice(0).forEach(r=>r.done(""));
}
export function signOut() {
  localStorage.removeItem("stoke.person");
  fetch("/auth/logout", { method: "POST", credentials: "same-origin" }).finally(() => {
    location.assign("/");
  });
}
export function selectUser(me:string) {
  if (!useWorkspace.getState().demoPicker || !prepareAccount(me)) return;
  if(scopedWorkspace && me!==useWorkspace.getState().me){
    // Reset all in-memory result sets, drafts and directory state together.
    localStorage.setItem("stoke.person",me);
    location.reload();
    return;
  }
  setActingAs(me);
  localStorage.setItem("stoke.person",me);
  useWorkspace.setState({me,pins:[]});
  activate(me);
}
function activate(me:string) {
  layer();
  void Promise.all([import("../src/live/client"), import("../src/live/presenceClient")]).then(([live, pres]) => {
    live.setLiveIdentity(me);
    live.setLiveEnabled(true);
    pres.setPresenceIdentity(me, true);
  });
  awaiting.splice(0).forEach(r=>r.done(me));
  if(me) void loadPins(me);
}
async function loadPins(me:string){
  try {
    const r=await read("Basic/"+await preferenceId(me));
    if(useWorkspace.getState().me===me)useWorkspace.setState({pins:pinsOf(r)});
    return r;
  }catch(e){if(!(e instanceof ApiError && [404,410].includes(e.status)))throw e}
}
export async function pin(key:string,desired?:boolean,onError?:(message:string)=>void) {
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
  }catch(e:any){if(onError)onError(e.message);else notify(e.message,"error")}
}
let timer:ReturnType<typeof setTimeout>;
export function notify(message:string,kind:"success"|"error"="success"){
  clearTimeout(timer);useChrome.setState({notice:{message,kind}});
  timer=setTimeout(()=>useChrome.setState({notice:undefined}),4500);
}
function sync(){
  const next=route();
  ensureRouteCss(next.path);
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
// Results and detail links push by default. Refinements of the current
// results replace the URL, preserving native open-in-new-tab behavior.
export function Link({to,onClick,replace=false,...props}:Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>,"href">&{to:string;replace?:boolean}) {
  return <a {...props} href={to} onClick={e=>{
    onClick?.(e);
    if(e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||e.button||props.target||!to.startsWith("/"))return;
    e.preventDefault();go(to,replace);
  }}/>;
}
