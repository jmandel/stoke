import { family, type Form } from "./source";
import type { Entry } from "./convert";

export const attendance=(f:Form)=>family(f).endsWith("attendance");

// Only generated for actual exported entries. Keep columns for obsolete
// field keys and show literal values rather than inferring attendance.
export function snapshot(f:Form,rows:Entry[]){
  if(!rows.length)throw Error("No attendance entries supplied");
  const labels=new Map(f.fields.map(v=>[v.fieldName,v.fieldLabel]));
  for(const row of rows)for(const k of Object.keys(row.fields))if(!labels.has(k))labels.set(k,k);
  const escape=(s:string)=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  const th=(s:string)=>"<th>"+escape(s)+"</th>";
  const td=(x:unknown)=>"<td>"+(x===undefined?"":escape(typeof x==="string"?x:JSON.stringify(x)))+"</td>";
  return '<!doctype html><meta charset="utf-8"><title>Attendance archive</title><table><caption>'+
    escape(f.page.title)+" · "+rows.length+" exported entries</caption><thead><tr>"+th("Record")+th("Recorded")+
    [...labels.values()].map(th).join("")+"</tr></thead><tbody>"+rows.map(row=>
      "<tr>"+td(row.id)+td(row.authored)+[...labels.keys()].map(k=>td(Object.hasOwn(row.fields,k)?row.fields[k]:undefined)).join("")+"</tr>"
    ).join("")+"</tbody></table>";
}
