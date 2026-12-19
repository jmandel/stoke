import {EXT} from "../model";

// History is ordered most recent first. Never reach across a completed
// decision, reopening, or a different workflow for proposal context.
export function previousNote(rows:any[],workflow:string,action:string){
  const reviewing=workflow==="workflow-fhir-feedback"&&/^(propose|resolve-|defer|auto-approve$|will-fix$|reject-fix$|answer-question$|acknowledge-comment$|duplicate$|withdraw)/.test(action);
  for(const qr of rows){
    if(qr.status!=="completed")continue;
    const record=qr.extension?.find((e:any)=>e.url===EXT.transitionRecord);
    if(!record)continue;
    const part=(name:string)=>record.extension?.find((e:any)=>e.url===name);
    if(part("workflow")?.valueReference?.reference!=="Basic/"+workflow)return;
    const code=part("code")?.valueCode||"";
    if(reviewing&&!/^propose(?:-|$)/.test(code)){
      if(["request-input","provide-input","back-to-submitted","triage"].includes(code))continue;
      return;
    }
    if(qr.item?.some((i:any)=>i.linkId==="note"&&i.answer?.some((a:any)=>a.valueString?.trim())))return qr;
    return;
  }
}
