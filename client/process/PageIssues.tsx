import {pageUrl} from "../../src/wiki/urls";
import { useEffect, useState } from "react";
import { stateName, taskToIssue } from "../../src/model";
import type { Page } from "../../src/wiki/model";
import type { SubmittedPage } from "../../src/wiki/submission";
import { submittedPage } from "../../src/wiki/submission";
import { all, read } from "../api";
import { useData } from "../useData";
import { Link, useWorkspace } from "../workspace";

export const versionUrl = (v: SubmittedPage, title?:string) => pageUrl({id:v.id,title}) + "?version=" + v.version;

export function PageIssues({ page, space }: { page: Page; space: string }) {
  const trackers = useWorkspace((s) => s.trackers);
  const path = "Task?focus=Composition/" + page.id + "&_sort=-modified&_count=100";
  const { data, error } = useData(path, async (signal) => {
    const tasks = await all(path, signal);
    return tasks.map(taskToIssue);
  });
  const url = "/issues/new?" + new URLSearchParams({ space, page: page.id, version: page.versionId! });
  return (
    <>
      <p>Link an issue to the published text of version {page.versionId}. Embedded lists stay live.</p>
      <Link className="button primary small" to={url}>
        Create linked issue
      </Link>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <div className="spinner" />}
      {data && !data.length && <p className="muted">No issues linked to this page yet.</p>}
      <ol>
        {data?.map((i) => {
          const tr = trackers.find((t) => t.id === i.tracker);
          const pageRef = submittedPage(i.raw);
          return (
            <li key={i.id}>
              <Link to={"/browse/" + i.key}>
                <span className="mono">{i.key}</span> · {i.summary}
              </Link>
              <div className="muted">
                {tr ? stateName(tr, i.status) : i.status}
                {pageRef && (
                  <>
                    {" "}
                    · <Link to={versionUrl(pageRef,page.title)}>Version {pageRef.version}</Link>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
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
