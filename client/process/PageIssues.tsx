import { replaceFilters } from "../useListFilters";
import { listOffset } from "../wiki/readerFilters";
import {pageUrl} from "../../src/wiki/urls";
import { useEffect, useMemo, useState } from "react";
import { mentionedKeys } from "../wiki/prose";
import { dispositionHeading } from "../../src/workflow/preferred";
import { stateName, taskToIssue, resolutionName, SYS_ISSUE_KEY, type Issue } from "../../src/model";
import type { Page } from "../../src/wiki/model";
import type { SubmittedPage } from "../../src/wiki/submission";
import { submittedPage } from "../../src/wiki/submission";
import { all, read } from "../api";
import { useData } from "../useData";
import { Link, useWorkspace } from "../workspace";

export const versionUrl = (v: SubmittedPage, title?:string) => pageUrl({id:v.id,title}) + "?version=" + v.version;

function CurrentIssue({issue:i, page}:{issue:Issue;page?:Page}) {
  const tr=useWorkspace(s=>s.trackers.find(t=>t.id===i.tracker));
  const source=page && submittedPage(i.raw);
  const label=tr && dispositionHeading(tr,i);
  return <li>
    <Link to={"/browse/"+i.key}><span className="mono">{i.key}</span> · {i.summary}</Link>
    <div className="muted">
      {tr ? stateName(tr,i.status) : i.status}
      {source && <> · <Link to={versionUrl(source,page?.title)}>Version {source.version}</Link></>}
    </div>
    {i.resolution && <div>{label || "Resolution"} · {resolutionName(tr,i.resolution)}</div>}
  </li>;
}

function Mentions({keys,version}:{keys:string[];version?:string}) {
  const size=20;
  const href = useWorkspace((s) => s.href);
  const offset = listOffset(new URL(href, location.origin).searchParams.get("mentionsPage"), size, keys.length);
  const setOffset = (value: number) => replaceFilters({ mentionsPage: value ? String(value / size + 1) : "" });
  const batch=keys.slice(offset,offset+size);
  const path=batch.length ? "Task?"+new URLSearchParams({
    identifier:batch.map(k=>SYS_ISSUE_KEY+"|"+k).join(","),_count:String(size),
    _elements:"id,identifier,description,status,businessStatus,statusReason,extension"
  }) : "";
  const {data,error}=useData(path,async signal=>{
    const tasks=(await all(path,signal)).map(taskToIssue);
    const byKey=new Map(tasks.map(i=>[i.key,i]));
    return batch.flatMap(key=>byKey.get(key) ?? []);
  });
  if (!path) return null;
  return <section className="folio-mentions">
    <h3>Mentioned in version {version}</h3>
    <p className="muted">Current status and disposition</p>
    {error ? <p role="alert">{error}</p> : !data ? <p role="status">Finding issues…</p> :
      data.length ? <ol>{data.map(i=><CurrentIssue key={i.id} issue={i}/>)}</ol> :
      <p className="muted">No matching issues in this set.</p>}
    {keys.length>size && <div className="folio-mention-pages">
      <button className="button small" disabled={!offset} onClick={()=>setOffset(offset-size)}>Previous</button>
      {offset+1}–{offset+batch.length} of {keys.length}
      <button className="button small" disabled={offset+size>=keys.length} onClick={()=>setOffset(offset+size)}>Next</button>
    </div>}
  </section>;
}

export function PageIssues({ page, text }: { page: Page; text:string }) {
  const trackers=useWorkspace(s=>s.trackers);
  const keys=useMemo(()=>mentionedKeys(text,new Set(trackers.map(t=>t.key))),[text,trackers]);
  const path = "Task?focus=Composition/" + page.id + "&_sort=-modified&_count=100";
  const { data, error } = useData(path, async (signal) => (await all(path,signal)).map(taskToIssue));
  return <>
    {error && <p role="alert">{error}</p>}
    {!data && !error && <div className="spinner" />}
    {!!data?.length && <>
      <h3>Submitted versions</h3>
      <ol>{data.map(i=><CurrentIssue key={i.id} issue={i} page={page}/>)}</ol>
    </>}
    <Mentions key={page.id+"/"+page.versionId} keys={keys} version={page.versionId}/>
    {data && !data.length && !keys.length && <p className="muted">No issue references in this version.</p>}
  </>;
}

export function IssuePage({ task }: { task: any }) {
  const v = submittedPage(task);
  if (!v) return null;
  return (
    <div className="iq-source-page">
      <span>Submitted page</span>
      <Link to={versionUrl(v,task.focus?.display)}>
        {task.focus?.display || v.id} · Version {v.version}
      </Link>
      <Link to={pageUrl({id:v.id,title:task.focus?.display}) + "?activity=issues"}>Current page</Link>
    </div>
  );
}

// Starting from a tracker instead of a page. The selected result carries
// its observed version so a simultaneous publish never substitutes new text.
export function PageChoice({ tracker, space, type }: { tracker: string; space: string; type?: string }) {
  const [query, setQuery] = useState("");
  const [term, search] = useState("");
  const spaces = useWorkspace((s) => s.spaces);
  useEffect(() => {
    const timer = setTimeout(() => search(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const path =
    "Composition?type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject,date,meta&_sort=-date&_count=12" +
    (term ? "&title:contains=" + encodeURIComponent(term) : "");
  const { data, error } = useData(path, (signal) => read(path, signal));
  return (
    <section className="iq-page-choice">
      <label>
        Published page
        <input
          type="search"
          className="input"
          placeholder="Find a published page by title"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      {data && !data.entry?.length && <p>No published pages found.</p>}
      <div aria-busy={!data || term !== query.trim()}>
        {data?.entry?.map(({ resource: p }: any) => {
          const key = spaces.find((x) => "Group/" + x.id === p.subject?.reference)?.key;
          const params = new URLSearchParams({
            tracker,
            space,
            ...(type && { type }),
            page: p.id,
            version: p.meta.versionId,
          });
          return (
            <Link key={p.id} to={"/issues/new?" + params}>
              <span>{p.title}</span>
              <small>
                {key} · v{p.meta.versionId}
              </small>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
