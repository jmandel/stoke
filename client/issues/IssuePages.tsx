import { useState } from "react";
import { mentionBatch, mentionSearch, pageMention } from "../../src/wiki/issueMentions";
import { useData } from "../useData";
import { read } from "../api";
import { Link } from "../workspace";
import { useDirectory } from "./useDirectory";

export function IssuePages({issueKey}: {issueKey:string}) {
  const {spaces} = useDirectory();
  const [offset, change] = useState(0);
  const path = mentionSearch(issueKey,offset);
  const {data,error} = useData(path, async signal => {
    const bundle = await read(path,signal);
    const pages = (bundle.entry || []).flatMap(({resource}:any)=>{
      const mention = pageMention(resource,issueKey);
      return mention ? [mention] : [];
    }) as NonNullable<ReturnType<typeof pageMention>>[];
    return {pages, more: !!bundle.link?.some((l:any)=>l.relation==="next")};
  });

  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p role="status">Finding published pages…</p>;
  if (!data.pages.length && !offset && !data.more) return null;
  return <div className="iq-mentions">
    <strong>Mentioned in</strong>
    {!data.pages.length && <p className="muted">No exact mentions in this batch.</p>}
    {data.pages.map(({id,space,meeting,published,version,title,url,snippet})=>
      <div key={id} className="iq-mention">
        <Link to={url}>{title}</Link>
        <small>{[spaces.find(s=>s.id===space)?.key, meeting ? "Meeting "+meeting.slice(0,10) :
          published && "Published "+published.slice(0,10), "v"+version].filter(Boolean).join(" · ")}</small>
        <details>
          <summary>Passage</summary>
          <p>{snippet.before}<mark>{snippet.match}</mark>{snippet.after}</p>
        </details>
      </div>)}
    {(offset>0 || data.more) && <div className="iq-line">
      <button className="button" disabled={!offset} onClick={()=>change(offset-mentionBatch)}>Previous</button>
      <button className="button" disabled={!data.more} onClick={()=>change(offset+mentionBatch)}>Next</button>
    </div>}
  </div>;
}
