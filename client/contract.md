Import {useWorkspace,Link,go,notify,identify} from '../workspace'
useWorkspace(s=>s.me) string Practitioner id or ""
State also path:string (no query), href:string (path+search), spaces:Space[], trackers:Tracker[], users:Map<string,User>, workflows:Workflow[], fieldSets:FieldSet[], reload:()=>Promise<void>, focusSpace:(key:string)=>void (wiki calls on loaded page in effect), revision:number, refresh:()=>void (invalidate)
<Link to="..." className="..." title="..."> translates all anchor props except href.
go(url:string,replace=false). notify(message:string,kind?:'error'|'success'). identify():Promise<string> prompts account, resolves "" on cancel.
Import {read,write,all} from '../api'
read<T=any>(path:string,signal?:AbortSignal):Promise<T>
write<T=any>(method:string,path:string,body?:unknown,headers?:Record<string,string>):Promise<T>
all<T=any>(path:string,signal?:AbortSignal):Promise<T[]> paginate all. Paths like Task/123 (no /fhir/). Errors throw ApiError extends Error { status:number, data:any }. Body is parsed JSON. API sends current acting-as and Prefer return=representation. No implicit notifications.
Use named export AgentButton from '../Agent' props {target:AgentTarget} type from src/agent/targets.ts (pure). I'll implement.
CSS linked in index.html. Shared tokens as previously specified, --topbar:52px. Header and sidebar external. Main fills rest. Page-layout child width 100%. Global classes .button (.primary .quiet .small), .icon-button, .input, .muted, .mono, .eyebrow, .spinner, .avatar, .modal-backdrop, .dialog. Body 14px Inter. Prefix other styles. Icons lucide-react. No imports from legacy views, old React hooks/components/store. Keep domain and server. Put helpers within your own new folder.
