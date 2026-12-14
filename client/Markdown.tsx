import {binaryPath,downloadBinary,useInlineFiles} from "./scopedMedia";
import {scopedWorkspace} from "./api";
import {isLegacyWiki} from "../src/port/legacyWiki";
import {creationFromPath} from "../src/wiki/creation";
import React,{useMemo} from "react";
import {marked} from "marked";
import DOMPurify from "dompurify";
import {go,useWorkspace} from "./workspace";
import {peopleIndex} from "./mentionHandles";
import {handlePattern} from "../src/blocks/model";

export function Markdown({text,className="",recipients,wiki=false}:{text:string;wiki?:boolean;className?:string;recipients?:{reference?:string}[]}){
  const users=useWorkspace(s=>(wiki||recipients?.length)&&text.includes("@")?s.users:undefined);
  const html=useMemo(()=>{
    const result=DOMPurify.sanitize(marked.parse(text||"",{async:false,gfm:true}) as string,{USE_PROFILES:{html:true},FORBID_TAGS:["style","form","iframe","button","object","video","source","audio","picture"],FORBID_ATTR:["style","srcset","autofocus"],RETURN_DOM_FRAGMENT:true});
    if(!result)return "";
    // Horizontal panning belongs to the grid, never to nearby paragraphs.
    for(const table of result.querySelectorAll("table")){
      if (wiki) for (const cell of table.querySelectorAll("th,td")) {
        // Plain roster entries are observations. Only indexed actions receive
        // an interactive control in the published reader.
        for (const node of [cell.firstChild, ...Array.from(cell.querySelectorAll("br"), br => br.nextSibling)]) {
          if (node instanceof Text)
            node.data = node.data.replace(/^(\s*)\[([ xX])\](?=\s|$)/, (_, space, mark) => space + (mark === " " ? "☐" : "☑"));
        }
      }
      const scroll=document.createElement("div");
      scroll.className="md-grid-scroll";
      table.replaceWith(scroll);
      scroll.append(table);
    }
    for(const el of result.querySelectorAll("img")){
      const path=el.getAttribute("src")||"";
      el.removeAttribute("data-stoke-file");
      if(!binaryPath.test(path)) el.replaceWith(document.createTextNode(el.alt||"[external image]"));
      else if(scopedWorkspace){
        el.removeAttribute("src");
        el.dataset.stokeFile=path;
      }
    }
    for(const a of result.querySelectorAll("a")){
      if (/^\/fhir\/Binary\/[\w.-]+$/.test(a.getAttribute("href") || "")) a.download = "";
      if (isLegacyWiki(a.href)) {
        const cite=document.createElement("span");
        cite.title=a.href;
        cite.append(...a.childNodes," ");
        const reason=document.createElement("em");
        reason.textContent="(defunct wiki)";
        cite.append(reason);
        a.replaceWith(cite);
        continue;
      }
      if(/^https?:\/\/jira.hl7.org\/browse\/[A-Z]+-\d+$/.test(a.href))a.href=a.pathname;
      if(a.origin===location.origin && creationFromPath(a.pathname+a.search))a.classList.add("create-child");
      if(a.origin!==location.origin){a.target="_blank";a.rel="noopener noreferrer"}
    }
    if(users){
      const names=peopleIndex(users);
      // Wiki mentions are navigation only. Comments retain their recorded recipient boundary.
      const allowed=recipients && new Set(recipients.map(r=>r.reference));
      const walker=document.createTreeWalker(result,NodeFilter.SHOW_TEXT);
      const nodes:Text[]=[];
      while(walker.nextNode())nodes.push(walker.currentNode as Text);
      for(const node of nodes){
        if(node.parentElement?.closest("code,pre,a")||!node.data.includes("@"))continue;
        const fragment=document.createDocumentFragment();
        let pos=0;
        for(const match of node.data.matchAll(handlePattern)){
          const person=names.resolve(match[1]);
          if(!person||(allowed&&!allowed.has("Practitioner/"+person.id)))continue;
          const link=document.createElement("a");
          link.href="/people/"+encodeURIComponent(person.id);
          link.textContent="@"+person.name;
          link.title=match[0];
          fragment.append(node.data.slice(pos,match.index),link);
          pos=match.index+match[0].length;
        }
        if(pos){fragment.append(node.data.slice(pos));node.replaceWith(fragment)}
      }
    }
    const wrapper=document.createElement("div");wrapper.append(result);return wrapper.innerHTML;
  },[text,users,recipients]);
  const files=useInlineFiles(html);
  return <div ref={files} className={"markdown "+className} dangerouslySetInnerHTML={{__html:html}} onClick={e=>{
    const link=(e.target as Element).closest("a");
    if(link&&binaryPath.test(link.getAttribute("href")||""))return downloadBinary(e,link);
    if(!link||e.ctrlKey||e.metaKey||e.shiftKey||link.origin!==location.origin||link.pathname.startsWith("/fhir/")||link.getAttribute("href")?.startsWith("#"))return;
    e.preventDefault();go(link.pathname+link.search+link.hash);
  }}/>;
}
