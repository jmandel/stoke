import React,{useMemo} from "react";
import {marked} from "marked";
import DOMPurify from "dompurify";
import {go} from "./workspace";

export function Markdown({text,className=""}:{text:string;className?:string}){
  const html=useMemo(()=>{
    const result=DOMPurify.sanitize(marked.parse(text||"",{async:false,gfm:true}) as string,{USE_PROFILES:{html:true},FORBID_TAGS:["style","form","iframe","button","object","video","source","audio","picture"],FORBID_ATTR:["style","srcset","autofocus"],RETURN_DOM_FRAGMENT:true});
    if(!result)return "";
    // Horizontal panning belongs to the grid, never to nearby paragraphs.
    for(const table of result.querySelectorAll("table")){
      const scroll=document.createElement("div");
      scroll.className="md-grid-scroll";
      table.replaceWith(scroll);
      scroll.append(table);
    }
    for(const el of result.querySelectorAll("img")){
      if(!/^\/fhir\/Binary\/[\w.-]+$/.test(el.getAttribute("src")||""))el.replaceWith(document.createTextNode(el.alt||"[external image]"));
    }
    for(const a of result.querySelectorAll("a")){
      if(/^https?:\/\/jira.hl7.org\/browse\/[A-Z]+-\d+$/.test(a.href))a.href=a.pathname;
      if(a.origin!==location.origin){a.target="_blank";a.rel="noopener noreferrer"}
    }
    const wrapper=document.createElement("div");wrapper.append(result);return wrapper.innerHTML;
  },[text]);
  return <div className={"markdown "+className} dangerouslySetInnerHTML={{__html:html}} onClick={e=>{
    const link=(e.target as Element).closest("a");
    if(!link||e.ctrlKey||e.metaKey||e.shiftKey||link.origin!==location.origin||link.pathname.startsWith("/fhir/")||link.getAttribute("href")?.startsWith("#"))return;
    e.preventDefault();go(link.pathname+link.search+link.hash);
  }}/>;
}
