import {useEffect,useState} from "react";
import {answerText,type Answer} from "../../src/forms/model";
import {familySet,optionSystem,type FeedbackOption,type FeedbackSet} from "../../src/workflow/feedback";
import {read} from "../api";
import {useSnapshot} from "../useData";

// Suggestions only. A missing catalogue or retired key cannot replace a
// supplied value or prevent reporting feedback on an older publication.
export function useFeedbackOptions(enabled:boolean,specs:Answer[]|undefined) {
  const {data:family}=useSnapshot(enabled?familySet:"",signal=>read<FeedbackSet>("ValueSet/"+familySet,signal));
  const names=new Set(specs?.map(answerText));
  const available=family?.expansion?.contains ?? [];
  const ids=available.filter(r=>names.has(r.code)).map(r=>"jira-"+r.code).join(",");
  const [loaded,set]=useState<{ids:string;choices:FeedbackOption[]}>({ids:"",choices:[]});
  useEffect(()=>{
    if(!ids)return;
    const c=new AbortController();
    const path="ValueSet?_id="+encodeURIComponent(ids)+"&_count=100";
    read(path,c.signal).then(b=>{
      if(!c.signal.aborted)set({ids,choices:(b.entry??[]).flatMap((e:{resource:FeedbackSet})=>e.resource.expansion?.contains??[])});
    }).catch(()=>{if(!c.signal.aborted)set({ids,choices:[]})});
    return ()=>c.abort();
  },[ids]);
  return (field:string,typed:string)=>{
    if(!enabled)return [];
    const list=field==="specification"?available:loaded.ids===ids?loaded.choices:[];
    const system=optionSystem(field),query=typed.toLowerCase().trim();
    const found=new Map<string,string>();
    for(const x of list){
      if(x.system!==system || x.inactive || !(x.code+" "+x.display).toLowerCase().includes(query)) continue;
      found.set(x.code,x.display);
      if(found.size===50) break;
    }
    return Array.from(found);
  };
}
