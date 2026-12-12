import { stateName, taskToIssue } from "../../src/model";
import { type Page } from "../../src/wiki/model";
import { submittedPage, type SubmittedPage } from "../../src/wiki/submission";
import { all } from "../api";
import { useData } from "../useData";
import { Link, useWorkspace } from "../workspace";

export const versionUrl = (v: SubmittedPage) => "/pages/" + v.id + "?version=" + v.version;

export function PageIssues({ page, space }: { page: Page; space: string }) {
  const trackers = useWorkspace(s => s.trackers);
  const path = "Task?focus=Composition/" + page.id + "&_sort=-modified&_count=100";
  const {data, error} = useData(path, async signal => {
    const tasks = await all(path, signal);
    return tasks.map(taskToIssue);
  });
  const url = "/issues/new?" + new URLSearchParams({space, page: page.id, version: page.versionId!});
  return <>
    <p>Link an issue to the published text of version {page.versionId}. Embedded lists stay live.</p>
    <Link className="button primary small" to={url}>Create linked issue</Link>
    {error && <p role="alert">{error}</p>}
    {!data && !error && <div className="spinner" />}
    {data && !data.length && <p className="muted">No issues linked to this page yet.</p>}
    <ol>{data?.map(i => {
      const tr = trackers.find(t => t.id === i.tracker);
      const pageRef = submittedPage(i.raw);
      return <li key={i.id}>
        <Link to={"/browse/" + i.key}><span className="mono">{i.key}</span> · {i.summary}</Link>
        <div className="muted">{tr ? stateName(tr, i.status) : i.status}
          {pageRef && <> · <Link to={versionUrl(pageRef)}>Version {pageRef.version}</Link></>}
        </div>
      </li>;
    })}</ol>
  </>;
}

export function IssuePage({task}: {task:any}) {
  const v = submittedPage(task);
  if (!v) return null;
  return <div className="iq-source-page">
    <span>Submitted page</span>
    <Link to={versionUrl(v)}>{task.focus?.display || v.id} · Version {v.version}</Link>
    <Link to={"/pages/" + v.id + "?activity=issues"}>Current page</Link>
  </div>;
}
