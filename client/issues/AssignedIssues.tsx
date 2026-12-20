import { ChevronLeft, ChevronRight, ListChecks } from "lucide-react";
import { useEffect, useState } from "react";
import { onNotice, watchKind } from "../../src/live/client";
import { statusLabel, type Space } from "../../src/model";
import { read, searchEngine } from "../api";
import { useData, useSnapshot } from "../useData";
import { Link, useWorkspace } from "../workspace";
import { assignedPage, assignedPath, supportsAssignments } from "./assignedQueue";
import { officialHome } from "../officialHome";

export function AssignedIssues({ space }: { space: Space }) {
  const spaces = useWorkspace(s => s.spaces);
  const me = useWorkspace(s => s.me);
  const unit = space.homeUnit;
  const home = officialHome(spaces, unit);
  const [attempt, retry] = useState(0);
  const nativeSupported = searchEngine === "native-postgres";
  const { data: probed, error } = useSnapshot(
    home?.id === space.id && !nativeSupported ? "metadata/" + attempt : "",
    async signal => supportsAssignments(await read("metadata", signal)),
  );
  const supported = home?.id === space.id && (nativeSupported || !!probed);
  if (error) return (
    <p className="assigned-issues" role="alert">
      Couldn’t check for assigned issues.{" "}
      <button className="button small" onClick={() => retry(n => n + 1)}>Try again</button>
    </p>
  );
  return supported && unit ? <Queue key={JSON.stringify([me, unit])} unit={unit} homeKey={space.key} /> : null;
}

// Keep cursors in this tab only. Every return reads the page again under
// the current grant. An expired cursor can be discarded with Reload issues.
const visits = new Map<string, { unit: string; pages: string[] }>();
useWorkspace.subscribe((next, prev) => {
  if (next.me !== prev.me) visits.clear();
});

function Queue({ unit, homeKey }: { unit: string; homeKey: string }) {
  const trackers = useWorkspace(s => s.trackers);
  const [pages, setPages] = useState(() => {
    const visit = visits.get(history.state?.assignedVisit);
    return visit?.unit === unit ? visit.pages : [assignedPath(unit)];
  });
  const [refresh, increment] = useState(0);
  const [changed, setChanged] = useState(false);
  const first = pages.length === 1;
  const path = pages[pages.length - 1];
  const { data, error } = useData(path, async signal => {
    const page = assignedPage(await read(path, signal), unit);
    if (page.next && pages.includes(page.next)) throw Error("Repeated issue cursor");
    return page;
  }, String(refresh));

  useEffect(() => {
    let timer: number;
    const off = watchKind("issue");
    const stop = onNotice(n => {
      if (n.slot !== "gap" && !(n.slot === "kind" && n.refs.some(ref => ref.startsWith("Task/")))) return;
      clearTimeout(timer);
      // Keep a reader on their chosen snapshot while paging.
      timer = window.setTimeout(() => first ? increment(x => x + 1) : setChanged(true), 600);
    });
    return () => { clearTimeout(timer); off(); stop(); };
  }, [first]);

  function move(paths: string[]) {
    const key = history.state?.assignedVisit ?? crypto.randomUUID();
    if (!history.state?.assignedVisit) history.replaceState({ ...history.state, assignedVisit: key }, "");
    visits.delete(key);
    if (paths.length > 1) visits.set(key, { unit, pages: paths });
    if (visits.size > 30) visits.delete(visits.keys().next().value!);
    setPages(paths);
  }

  function restart() {
    move([assignedPath(unit)]);
    setChanged(false);
    increment(x => x + 1);
  }
  const next = data?.next;
  const counts = new Map<string, number>();
  const rows = data?.issues.map(issue => {
    const status = statusLabel(trackers.find(t => t.id === issue.tracker), issue)
      || issue.raw?.businessStatus?.text || issue.raw?.status || "Open";
    counts.set(status, (counts.get(status) ?? 0) + 1);
    return { issue, status };
  });
  return (
    <section className="assigned-issues" aria-label="Open issues for this group">
      <div className="assigned-heading">
        <h2><ListChecks aria-hidden size={17} /> Open issues for this group</h2>
        <Link to={"/s/" + encodeURIComponent(homeKey) + "/issues"}>View all open issues →</Link>
      </div>
      {error ? (
        <p role="alert">Couldn’t load assigned issues. <button className="button small" onClick={restart}>Reload issues</button></p>
      ) : !data ? <p role="status" className="assigned-loading">Loading assigned issues…</p> :
        !rows?.length ? <p role="status">No visible open issues are assigned to this group.</p> :
        <>
          <p className="muted">On this page · {[...counts].map(([status, count]) => status + " (" + count + ")").join(" · ")}</p>
          <ul>{rows.map(({ issue, status }) => (
            <li key={issue.id}>
              <Link to={"/browse/" + encodeURIComponent(issue.key)}
                aria-label={[issue.key, issue.summary, status].join(", ")}>
                <span className="mono">{issue.key}</span>
                <span className="assigned-summary">{issue.summary}</span>
                <span className="assigned-state">{status}</span>
              </Link>
            </li>
          ))}</ul>
        </>}
      {(!first || next) && (
        <div className="assigned-pages">
          {changed && <button className="button small" onClick={restart}>Show latest</button>}
          <button className="button small" aria-label="Previous issues" disabled={first}
            onClick={() => move(pages.slice(0, -1))}><ChevronLeft aria-hidden size={14} /> Previous</button>
          <span aria-live="polite">Page {pages.length}</span>
          <button className="button small" aria-label="Next issues" disabled={!next}
            onClick={() => next && move([...pages, next])}>Next <ChevronRight aria-hidden size={14} /></button>
        </div>
      )}
    </section>
  );
}
