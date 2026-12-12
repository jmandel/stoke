import {useEffect,useState,type ReactNode} from 'react'
import {ArrowRight,ChevronRight,ChevronDown,Copy,Edit3,ExternalLink,History,Link2,MessageSquare,Plus,UserRound,Workflow,X} from 'lucide-react'
import {commToComment,issueToTask,PRIORITIES,stateName,taskToIssue,transitionsFrom,type Issue,type Space,type Tracker,type Transition} from '../../src/model'
import {applyTransition} from "../../src/workflow/engine"
import {answerText,type QuestionnaireResponse} from '../../src/forms/model'
import {issueTargetFor} from '../../src/agent/targets'
import {useWorkspace,Link,go,identify,notify} from '../workspace'
import {all,read,write} from '../api'
import {AgentButton} from '../Agent'
import {Markdown} from '../Markdown'
import {Ballot} from '../process/Panels'
import {Form} from './Form'
import {field,user} from './query'
import {State,IssueRows} from './Issues'
import {Sheet} from './tools'

function guard(i:Issue){
 if(!i.versionId)throw Error('Missing revision. Reload this issue before editing.')
 return {'If-Match':'W/"'+i.versionId+'"'}
}
function useResource<T>(id:string,load:(signal:AbortSignal)=>Promise<T>){
 const {revision,me}=useWorkspace()
 const [result,store]=useState<{id:string;value?:T;error?:string}>()
 useEffect(()=>{
  const ctrl=new AbortController()
  load(ctrl.signal).then(value=>{if(!ctrl.signal.aborted)store({id,value})},e=>{if(!ctrl.signal.aborted)store({id,error:e.message})})
  return ()=>ctrl.abort()
 },[id,revision,me])
 return result?.id===id?result:{value:undefined,error:undefined}
}
async function issueByKey(key:string,signal?:AbortSignal){
 const b=await read('Task?identifier='+encodeURIComponent(key)+'&_count=2',signal)
 const r=b.entry?.find((e:any)=>e.resource.identifier?.some((id:any)=>id.value===key))?.resource
 if(!r)throw Error('Issue unavailable. Check the key or choose a different account.')
 return taskToIssue(r)
}
function params(parts:any[]){return {resourceType:'Parameters',parameter:parts}}
const qrParam=(resource:QuestionnaireResponse)=>({name:'questionnaireResponse',resource})
async function transition(i:Issue,move:Transition,qr:QuestionnaireResponse){
 return write('POST','Task/'+i.id+'/$transition',params([{name:'transition',valueCode:move.code},qrParam(qr)]),guard(i))
}

function WorkflowForm({issue,move,tracker,space,done,cancel,stage}:{issue?:Issue;move?:Transition;tracker:Tracker;space:Space;done:(i:Issue)=>void;cancel:()=>void;stage?:(qr:QuestionnaireResponse)=>void}){
 const me=useWorkspace(s=>s.me)
 const path=issue&&move?'Task/'+issue.id+'/$populate?transition='+encodeURIComponent(move.code):'Task/$populate?'+new URLSearchParams({tracker:tracker.key,space:space.key})
 const {value,error}=useResource(path,async signal=>{
   const [p,person]=await Promise.all([read(path,signal),read('Practitioner/'+me,signal)])
   const get=(name:string)=>p.parameter.find((x:any)=>x.name===name)?.resource
   return {q:get('questionnaire'),qr:get('response'),person}
 })
 if(error)return <p role="alert">{error}</p>
 if(!value)return <div className="spinner"/>
 const draft={resourceType:'Task',status:'draft',intent:'order'}
 return <>
  {move&&issue&&<div className="iq-flow"><State i={issue}/><ArrowRight/>{stateName(tracker,move.to)}<small>{move.who==='anyone'?'':move.who+' only'}</small></div>}
  <Form key={path} questionnaire={value.q} response={value.qr} context={{issue:issue?.raw||draft,user:value.person,space:space.raw}} onCancel={cancel}
    submitLabel={stage?'Stage '+issue?.key:move?.name||'Create issue'}
    onSubmit={async qr=>{
      if(me!==useWorkspace.getState().me)throw Error('Account changed. Reopen the form.')
      if(stage&&issue&&move){
       const result=applyTransition({tracker,transition:move,q:value.q,qr,issue,who:me,now:new Date().toISOString(),ctx:{user:value.person,space:space.raw,issue:issue.raw}})
       if(result.errors.length)throw Error(result.errors.map(e=>e.message).join(' · '))
       stage(qr);return
      }
      const task=issue&&move?await transition(issue,move,qr):await write('POST','Task/$create',params([{name:'tracker',valueString:tracker.key},{name:'space',valueString:space.key},qrParam(qr)]))
      done(taskToIssue(task))
    }}/>
 </>
}
export function CreateIssue(){
 const {trackers,spaces,href,me,refresh}=useWorkspace()
 const url=new URL(href,location.origin)
 const eligible=trackers.filter(t=>!['BALLOT','REVIEW'].includes(t.key)&&t.transitions.some(x=>!x.from.length))
 const [tracker,setT]=useState(url.searchParams.get('tracker')||'FHIR')
 const [space,setS]=useState(url.searchParams.get('space')||'')
 const tr=eligible.find(t=>t.key===tracker)||eligible[0]
 const choices=spaces.filter(s=>s.trackers.includes(tr?.id))
 const sp=spaces.find(s=>s.key===space)||choices.find(s=>s.key==='FHIRI')||choices[0]||spaces[0]
 return <div className="iq-create">
  <div className="iq-line"><Link to="/issues">Issues</Link> <ChevronRight/> New</div>
  <h1>Create issue</h1>
  <div className="iq-fields">
   <label>Tracker<select className="input" value={tr?.key} onChange={e=>{setT(e.target.value);setS('')}}>{eligible.map(t=><option key={t.id} value={t.key}>{t.key} · {t.name}</option>)}</select></label>
   <label>Responsible space<select className="input" value={sp?.key} onChange={e=>setS(e.target.value)}>{[...choices,...spaces.filter(s=>!choices.includes(s))].map(s=><option key={s.id} value={s.key}>{s.name} · {s.key}</option>)}</select></label>
  </div>
  {me&&tr&&sp?<WorkflowForm tracker={tr} space={sp} cancel={()=>go('/issues')} done={i=>{refresh();notify('Created '+i.key);go('/browse/'+i.key)}}/>:<button className="button primary" onClick={()=>identify()}>Choose account to create</button>}
 </div>
}

export function Detail({code,compact=false}:{code:string;compact?:boolean}){
 const d=useWorkspace()
 const {value:i,error}=useResource(code,s=>issueByKey(code,s))
 const [edit,setEdit]=useState<Issue>(),[move,setMove]=useState<{issue:Issue;move:Transition}>()
 const [more,expand]=useState(false),[info,details]=useState(false)
 if(error)return <div className="iq-empty"><p role="alert">{error}</p><Link to="/issues">Back to issues</Link></div>
 if(!i)return <div className="spinner"/>
 const tr=d.trackers.find(t=>t.id===i.tracker)
 const sp=d.spaces.find(s=>s.id===i.space)
 if(!tr)return <p>Tracker unavailable.</p>
 const protectedIssue=['BALLOT','REVIEW'].includes(tr.key)
 const moves=protectedIssue?[]:transitionsFrom(tr,i.status)
 const path='/browse/'+i.key
 const editable=async()=>{if(await identify())setEdit(i)}
 const pick=async(move:Transition)=>{if(await identify())setMove({issue:i,move})}
 const fields=tr.fields.filter(f=>i.fields[f.key]?.length)
 const facts=<aside className="iq-facts">
   <div className="iq-line"><h3>Details</h3></div>
   <dl>
     <dt>Assignee</dt><dd>{user(d,i.assignee)}</dd>
     <dt>Reporter</dt><dd>{user(d,i.reporter)}</dd>
     <dt>Priority</dt><dd>{field(i,'priority',d)}</dd>
     <dt>Type</dt><dd>{field(i,'type',d)}</dd>
     <dt>Space</dt><dd>{sp?<Link to={'/s/'+sp.key}>{sp.name}</Link>:i.space}</dd>
     <dt>Labels</dt><dd>{i.labels.join(', ')||'—'}</dd>
     {i.resolution&&<><dt>Disposition</dt><dd>{field(i,'resolution',d)}</dd></>}
     {['due','created','updated','resolved'].map(k=>field(i,k,d)&&<div className="iq-dl" key={k}><dt>{k}</dt><dd>{new Date(field(i,k,d)).toLocaleDateString()}</dd></div>)}
   </dl>
   {fields.length>0&&<><h3>Tracker fields</h3><dl>{fields.map(f=><div key={f.key} className="iq-dl"><dt>{f.name}</dt><dd>{f.type==='markdown'?<Markdown text={i.fields[f.key].join('\n')}/>:i.fields[f.key].join(', ')}</dd></div>)}</dl></>}
   <a href={'/fhir/Task/'+i.id} target="_blank" rel="noreferrer" className="iq-more">Task · version {i.versionId} <ExternalLink/></a>
 </aside>
 return <article className={'iq-detail'+(compact?' iq-mini':'')}>
   <header className="iq-line"><Link to={'/t/'+tr.key}>{tr.key}</Link><ChevronRight/><Link className="mono" to={path}>{i.key}</Link><span/>
    <button className="icon-button" title="Copy issue link" onClick={()=>navigator.clipboard.writeText(location.origin+path).then(()=>notify('Link copied'),()=>notify('Could not copy link','error'))}><Link2/></button>
    {!protectedIssue&&<button className="button small quiet" onClick={editable}><Edit3/> Edit</button>}
    <AgentButton target={issueTargetFor({task:i.raw,key:i.key,summary:i.summary,tracker:tr,spaceKey:sp?.key,spaceId:i.space})}/>
   </header>
   <h1>{i.summary}</h1>
   <div className="iq-flow">
     <State i={i}/>
     {!!moves.length&&<ArrowRight/>}
     {moves.slice(0,more?undefined:2).map(t=><button className="button small" key={t.code} title={t.name+' → '+stateName(tr,t.to)} onClick={()=>pick(t)}>{t.name}</button>)}
     {moves.length>2&&<button className="button small quiet" onClick={()=>expand(!more)}>{more?'Fewer':'More actions'}<ChevronDown/></button>}
     {tr.key==='REVIEW'&&<Link className="button" to={'/reviews?key='+i.key}>Open review</Link>}
   </div>
   <div className="iq-body"><div className="iq-story">
    {compact&&<><button className="iq-option" aria-expanded={info} onClick={()=>details(!info)}><UserRound/>{user(d,i.assignee)}<small>{info?'Hide details':'Show details'}</small><ChevronDown/></button>{info&&facts}</>}
    <h3>Description</h3>{i.description?<Markdown text={i.description}/>:<p className="muted">No description.</p>}
    {['FHIR','BALLOT'].includes(tr.key)&&<Ballot issue={i}/>}
    <details className="iq-links"><summary>Links &amp; subtasks {i.links.length?(' · '+i.links.length):''}</summary>
      {i.links.map((l,n)=><Reference key={n} type={l.type} id={l.target}/>)}
      {i.parent&&<Reference type="Parent" id={i.parent}/>}
      <IssueRows query={'parent = '+i.key} limit={6}/>
    </details>
    <Discussion issue={i}/>
   </div>{!compact&&facts}</div>
   {edit&&<Edit issue={edit} tracker={tr} close={()=>setEdit(undefined)}/>}
   {move&&sp&&<Sheet width={630} title={move.move.name} close={()=>setMove(undefined)}>
    <WorkflowForm issue={move.issue} move={move.move} tracker={tr} space={sp} cancel={()=>setMove(undefined)} done={()=>{setMove(undefined);notify('Updated '+i.key);d.refresh()}}/>
   </Sheet>}
 </article>
}

function Reference({type,id}:{type:string;id:string}){
 const path=id.includes('/')?id:'Task/'+id
 const {value,error}=useResource(path,s=>read(path,s))
 if(error||!value)return <p>{type} · {id}</p>
 if(value.resourceType!=='Task')return <p>{type} · <Link to={'/pages/'+value.id}>{value.title||id}</Link></p>
 const i=taskToIssue(value)
 return <p>{type} · <Link to={'/browse/'+i.key}>{i.key} {i.summary}</Link></p>
}

function Edit({issue:i,tracker:t,close}:{issue:Issue;tracker:Tracker;close:()=>void}){
 const d=useWorkspace()
 const [current,update]=useState(i),[assignee,set]=useState(i.assignee||''),[busy,wait]=useState(false),[error,fail]=useState('')
 const [link,connect]=useState(''),[labels,tag]=useState(i.labels.join(', '))
 const patch=(p:Partial<Issue>)=>update({...current,...p})
 async function save(){
  if(busy)return
  wait(true)
  try{
   const owner=assignee.trim()?d.users.get(assignee)||[...d.users.values()].find(u=>u.name===assignee||u.login===assignee):undefined
   if(assignee.trim()&&!owner)throw Error('Select a person from the directory or leave assignee blank.')
   const next={...current,assignee:owner?.id,labels:[...new Set(labels.split(',').map(x=>x.trim()).filter(Boolean))],modifiedBy:d.me,updated:new Date().toISOString()}
   if(link.trim()){
    const target=await issueByKey(link.trim().toUpperCase())
    if(target.id===i.id)throw Error('Choose a different issue.')
    next.links=[...next.links,{target:target.id,type:'relates to'}]
   }
   await write('PUT','Task/'+i.id,issueToTask(next,t),guard(i))
   notify('Saved '+i.key);close();d.refresh()
  }catch(e:any){fail(e.message)}finally{wait(false)}
 }
 return <Sheet title={'Edit '+i.key} width={670} close={close}>
  <form className="iq-editor" onSubmit={e=>{e.preventDefault();save()}}>
   <label>Summary<input className="input" required value={current.summary} onChange={e=>patch({summary:e.target.value})}/></label>
   <label>Description<textarea rows={6} className="input" value={current.description} onChange={e=>patch({description:e.target.value})}/></label>
   <div className="iq-fields">
    <label>Assignee<PersonInput value={assignee} set={set}/></label>
    <label>Responsible space<select className="input" value={current.space} onChange={e=>patch({space:e.target.value})}>{d.spaces.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
    <label>Priority<select className="input" value={current.priority} onChange={e=>patch({priority:e.target.value as Issue['priority']})}>{PRIORITIES.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <label>Due date<input className="input" type="date" value={current.due||''} onChange={e=>patch({due:e.target.value||undefined})}/></label>
    <label>Labels, separated by commas<input className="input" value={labels} onChange={e=>tag(e.target.value)}/></label>
    <label>Link related issue<input placeholder="Issue key" className="input" value={link} onChange={e=>connect(e.target.value)}/></label>
   </div>
   <details><summary>Tracker fields</summary>{t.fields.filter(f=>!t.locked.includes(f.key)).map(f=>{
     const setValues=(v:string)=>patch({fields:{...current.fields,[f.key]:v.split('\n')}})
     const v=current.fields[f.key]?.join('\n')||''
     return <label key={f.key}>{f.name}{f.multiple?' · one per line':''}
        {f.options?.length&&!f.multiple?<select className="input" value={v} onChange={e=>setValues(e.target.value)}><option value="">None</option>{f.options.map(o=><option key={o}>{o}</option>)}</select>:<textarea className="input" value={v} rows={f.multiple||f.type==='markdown'?3:1} onChange={e=>setValues(e.target.value)}/>}</label>
   })}</details>
   {error&&<p role="alert">{error}</p>}
   <div className="iq-actions"><button className="button quiet" type="button" onClick={close}>Cancel</button><button className="button primary" disabled={busy}>Save changes</button></div>
  </form>
 </Sheet>
}
function PersonInput({value,set}:{value:string;set:(x:string)=>void}){
 const users=useWorkspace(s=>s.users)
 return <><input className="input" type="search" list="iq-directory" value={value} onChange={e=>set(e.target.value)} placeholder="Unassigned"/>
 <datalist id="iq-directory">{[...users.values()].filter(u=>(u.name+' '+u.login+' '+u.id).toLowerCase().includes(value.toLowerCase())).slice(0,70).map(u=><option key={u.id} value={u.id}>{u.name}</option>)}</datalist></>
}

function Discussion({issue:i}:{issue:Issue}){
 const d=useWorkspace()
 const [history,set]=useState(false)
 const [message,type]=useState(''),[busy,wait]=useState(false),[editing,edit]=useState<any>()
 const target='Task/'+i.id
 const {value,error}=useResource(target+history,s=>history?all(target+'/_history?_since=1970-01-01T00:00:00Z&_count=100',s):all('Communication?part-of='+target+'&_sort=-sent&_count=100',s))
 async function send(){
   if(!message.trim()||busy||!await identify())return
   wait(true)
   try{
    const handles=Array.from(message.matchAll(/(?:^|\s)@([\w.-]+)/g),m=>m[1])
    const recipient=[...d.users.values()].filter(u=>handles.includes(u.login||u.id)).map(u=>({reference:'Practitioner/'+u.id}))
    await write(editing?'PUT':'POST',editing?'Communication/'+editing.id:'Communication',{resourceType:'Communication',status:'completed',sent:new Date().toISOString(),sender:{reference:'Practitioner/'+useWorkspace.getState().me},partOf:[{reference:target}],...editing,recipient,payload:[{contentString:message.trim()}]},editing?{'If-Match':'W/"'+editing.meta.versionId+'"'}:{})
    edit(undefined);type('');d.refresh()
   }catch(e:any){notify(e.message,'error')}finally{wait(false)}
 }
 return <div className="iq-notes">
  <div className="iq-line"><button className="button quiet" aria-pressed={!history} onClick={()=>set(false)}><MessageSquare/>Discussion</button><button className="button quiet" aria-pressed={history} onClick={()=>set(true)}><History/>History</button></div>
  {!history&&<><textarea className="input" placeholder="Add a comment, @mention someone…" rows={message?4:2} value={message} onChange={e=>type(e.target.value)}/>
   {message&&<div className="iq-actions"><button className="button quiet" onClick={()=>{type('');edit(undefined)}}>Cancel</button><button className="button primary" disabled={busy} onClick={send}>{editing?'Save edit':'Post comment'}</button></div>}</>}
  {error&&<p role="alert">{error}</p>}
  {value?.map((r,n)=>{
    if(history){
     const version=taskToIssue(r),prev=value[n+1]&&taskToIssue(value[n+1])
     return <details key={version.versionId}><summary>v{version.versionId} · {user(d,version.modifiedBy||version.reporter)} · {new Date(version.updated).toLocaleString()}</summary>
      {['summary','description','status','assignee','labels','priority','fields'].map(k=>{
       const v=(version as any)[k],old=prev?.[k as keyof Issue]
       return JSON.stringify(v)!==JSON.stringify(old)&&<p key={k}>{k} · {JSON.stringify(old)} → {JSON.stringify(v)}</p>
      })}</details>
    }
    const c=commToComment(r)
    return <section key={c.id} id={'comment-'+c.id}><div className="iq-line"><b>{user(d,c.author)}</b><small>{new Date(c.created).toLocaleString()}</small><span/>{c.author===d.me&&<button className="button quiet small" onClick={()=>{edit(r);type(c.body)}}>Edit</button>}</div><Markdown text={c.body}/></section>
  })}
 </div>
}

type BulkProps={items:Issue[];close:()=>void;finish:()=>void}
export function Bulk({items,close,finish}:BulkProps){
 const d=useWorkspace()
 const [mode,choose]=useState('label'),[value,set]=useState(''),[busy,wait]=useState(false),[error,fail]=useState('')
 const [review,inspect]=useState(false)
 const tracker=(i:Issue)=>d.trackers.find(t=>t.id===i.tracker)!
 const t=tracker(items[0])
 const moves=items.every(i=>i.tracker===t.id)?transitionsFrom(t,items[0].status).filter(m=>items.every(i=>transitionsFrom(t,i.status).some(o=>o.code===m.code))):[]
 const move=moves.find(m=>mode==='tx/'+m.code)
 const person=value.trim()?d.users.get(value)||[...d.users.values()].find(u=>u.name===value||u.login===value):undefined
 const ready=mode==='priority'?!!value:mode==='assignee'?!value||!!person:!!value.trim()
 async function apply(){
 if(!ready||!d.me||busy)return
 wait(true)
 try{
 const entry=items.map(i=>{
   const patch=mode==='label'?{labels:[...new Set([...i.labels,value.trim()])]}:mode==='priority'?{priority:value as Issue['priority']}:{assignee:person?.id}
   const resource=issueToTask({...i,...patch,updated:new Date().toISOString(),modifiedBy:d.me},tracker(i))
   return {resource,request:{method:'PUT',url:'Task/'+i.id,ifMatch:guard(i)['If-Match']}}
 })
 await write('POST','',{resourceType:'Bundle',type:'transaction',entry})
 notify('Updated '+items.length+' issues');finish()
 }catch(e:any){fail(e.message)}finally{wait(false)}
 }
 const operation=mode==='label'?'Add label':mode==='priority'?'Set priority':'Assign to'
 const preview=mode==='assignee'?person?.name||'Unassigned':mode==='priority'?PRIORITIES.find(p=>p.id===value)?.name:value
 if(items.some(i=>['REVIEW','BALLOT'].includes(tracker(i)?.key)))return <Sheet title="Selection" close={close}>Deselect ballot and review records before applying issue edits. Their own screens manage changes.</Sheet>
 if(move&&review)return <BatchTransition items={items} move={move} tracker={t} close={()=>inspect(false)} finish={finish}/>
 return <Sheet title={'Review '+items.length+' issues'} close={()=>!busy&&close()} width={580}>
   <div className="iq-editor">
   {review?<p>{operation} · <b>{preview}</b>. All revisions and permissions are checked in one transaction.</p>:<>
   <select className="input" aria-label="Bulk action" value={mode} onChange={e=>{choose(e.target.value);set('')}}>
    <option value="label">Add label</option><option value="priority">Set priority</option><option value="assignee">Assign</option>
    {moves.length>0&&<optgroup label="Shared transitions">{moves.map(m=><option key={m.code} value={'tx/'+m.code}>{m.name}</option>)}</optgroup>}
   </select>
   {move?<p>Review each form before submitting. {move.who!=='anyone'&&'Requires '+move.who+' access in each space.'}</p>:mode==='label'?<input className="input" placeholder="Label" value={value} onChange={e=>set(e.target.value)}/>:mode==='priority'?<select className="input" aria-label="New priority" value={value} onChange={e=>set(e.target.value)}><option value="">Select…</option>{PRIORITIES.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select>:<PersonInput value={value} set={set}/>}
   </>}
   <div className="iq-list">{items.map(i=><div key={i.id} className="iq-line"><b>{i.key}</b><span>{i.summary}</span><small>v{i.versionId}</small></div>)}</div>
   {error&&<p role="alert">{error}</p>}
   <div className="iq-actions">
   {review?<><button className="button quiet" disabled={busy} onClick={()=>inspect(false)}>Back</button><button className="button primary" disabled={busy||!ready} onClick={apply}>Apply to {items.length}</button></>:<button className="button primary" disabled={!move&&!ready} onClick={()=>inspect(true)}>{move?'Review forms':'Preview edit'}</button>}
   </div></div>
 </Sheet>
}
function BatchTransition({items,close,finish,move,tracker}:BulkProps&{move:Transition;tracker:Tracker}){
 const d=useWorkspace()
 const [step,set]=useState(0)
 const [drafts,save]=useState<Record<string,QuestionnaireResponse>>({})
 const [done,record]=useState<Record<string,string>>({}),[failed,report]=useState<Record<string,string>>({})
 const [busy,wait]=useState(false)
 const current=items[step]
 const space=current&&d.spaces.find(s=>s.id===current.space)
 const completed=Object.keys(done).length
 async function commit(){
 if(busy||!d.me)return
 wait(true)
 for(const i of items){
   if(done[i.id])continue
   if(d.me!==useWorkspace.getState().me)break
   try{
    const result=await transition(i,move,drafts[i.id])
    record(prev=>({...prev,[i.id]:'Saved · v'+result.meta.versionId}))
   }catch(e:any){report(prev=>({...prev,[i.id]:e.message}))}
 }
 wait(false)
 }
 function leave(){if(!busy){if(completed)finish();else close()}}
 return <Sheet title={move.name+' · '+(current?(step+1)+' of '+items.length:completed+' saved')} close={leave} width={620}>
  {current&&space?<><p><b>{current.key}</b> · {current.summary}</p>
    <WorkflowForm key={current.id} issue={current} tracker={tracker} space={space} move={move} done={()=>{}} cancel={leave} stage={qr=>{save({...drafts,[current.id]:qr});set(step+1)}}/>
   </>:current?<p role="alert">Unknown space. Clear selection and reload.</p>:<>
   <p>Each change is checked and saved separately against the selected revision. A retry skips confirmed changes.</p>
   <div className="iq-list">{items.map(i=><details key={i.id}>
    <summary>{i.key} · v{i.versionId} · {done[i.id]||failed[i.id]||'Ready'}</summary>
    <Answers response={drafts[i.id]}/>
   </details>)}</div>
   <div className="iq-actions">
     <button className="button quiet" disabled={busy} onClick={leave}>{completed?'Finish':'Cancel'}</button>
     {completed<items.length&&<button className="button primary" disabled={busy} onClick={commit}>{busy?'Saving…':Object.keys(failed).length?'Retry pending':'Submit '+items.length+' changes'}</button>}
   </div>
  </>}
 </Sheet>
}
function Answers({response}:{response:QuestionnaireResponse}){
 const lines=(items:QuestionnaireResponse['item']):ReactNode=>items?.map((x,i)=><div key={i}>{x.answer&&<p><strong>{x.text||x.linkId}</strong> · {x.answer.map(answerText).join(', ')}</p>}{lines(x.item)}{x.answer?.map((a,k)=><div key={k}>{lines(a.item)}</div>)}</div>)
 return <div>{lines(response.item)}<small>{response.questionnaire}</small></div>
}
