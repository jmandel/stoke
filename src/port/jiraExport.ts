import type {Database} from "bun:sqlite";
import {isRestricted} from "../workflow/replay";

export function jiraSelection(){
 const byKey=new Map<string,any>();
 const excluded=new Set<string>();
 function exclude(key:string){
  excluded.add(key);
  byKey.delete(key);
 }
 function include(db:Database){
  // Older flattened snapshots have no separate security table. A restriction
  // in any supplied export wins over a public version in another.
  if(db.query("select 1 from sqlite_master where lower(name)='restricted'").get()){
   for(const {key} of db.query<{key:string},[]>("select key from restricted").iterate())exclude(key);
  }
  for(const {key,data} of db.query<{key:string,data:string},[]>("select key,data from issues order by key").iterate()){
   if(excluded.has(key))continue;
   const issue=JSON.parse(data);
   if(issue.key!==key)throw Error("An issue has a different key in its JSON and database row. Check the Jira export.");
   if(isRestricted(issue))exclude(key);else byKey.set(key,issue);
  }
 }
 return {byKey,excluded,include}
}
