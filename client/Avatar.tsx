import React,{useState} from "react";
import type {User} from "../src/model";
import {useWorkspace} from "./workspace";
export function avatarInitials(name:string){
  const words=name.trim().split(/\s+/).map(w=>w.replace(/^[^\p{L}\p{N}]+/u,"")).filter(Boolean);
  if(!words.length)return "";
  return ((words[0][0]||"")+(words.length>1?words.at(-1)![0]:"")).toUpperCase();
}
export function Avatar({user,id,size=30}:{user?:User;id?:string;size?:number}){
  const person=useWorkspace(s=>user??s.users.get(id||""));
  const [failed,fail]=useState("");
  if(!person)return null;
  const key=Array.from(person.id).reduce((n,c)=>(n*31+c.charCodeAt(0))%65536,0);
  const url=person.avatar;
  const show=url&&url!==failed&&/^((\/fhir\/Binary\/[A-Za-z0-9.-]+$)|https:\/\/avatars\.githubusercontent\.com\/)/.test(url);
  return <span className="avatar" title={person.name} style={{width:size,height:size,fontSize:size*.38,background:`hsl(${key%360} 43% 89%)`,color:`hsl(${key%360} 47% 27%)`}}>
    {show?<img width={size} height={size} src={url} referrerPolicy="no-referrer" alt="" loading="lazy" onError={()=>fail(url)}/>:avatarInitials(person.name)}
  </span>;
}
