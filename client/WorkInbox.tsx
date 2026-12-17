import {pageUrl} from "../src/wiki/urls";
import React, { useEffect, useState } from "react";
import { Link, identify, useWorkspace } from "./workspace";
import { all } from "./api";
import { actionsOf, ownerSystem } from "../src/blocks/checklist";
import { Requests } from "./Requests";
import { Mentions } from "./Mentions";
import { IssueRows } from "./issues/Issues";

export function WorkInbox({ me }: { me: string }) {
  const params = new URL(
    useWorkspace((s) => s.href),
    location.origin,
  ).searchParams;
  const view = params.get("view");
  const mentions = view === "mentions";
  const requests = view === "requests";
  return (
    <article className="landing home">
      <h1>Inbox</h1>
      {!me ? (
        <div className="empty">
          <button className="button" onClick={() => identify()}>
            Choose an account to see your Inbox
          </button>
        </div>
      ) : (
        <>
          <nav className="tabs" aria-label="Inbox">
            <Link replace to="/inbox" aria-current={!mentions && !requests ? "page" : undefined}>
              My work
            </Link>
            <Link replace to="/inbox?view=requests" aria-current={requests ? "page" : undefined}>
              Requests
            </Link>
            <Link replace to="/inbox?view=mentions" aria-current={mentions ? "page" : undefined}>
              Mentions
            </Link>
          </nav>
          {requests ? (
            <Requests key={params.get("scope")} me={me} params={params} />
          ) : mentions ? (
            <Mentions me={me} />
          ) : (
            <Assignments me={me} />
          )}
        </>
      )}
    </article>
  );
}
function Assignments({ me }: { me: string }) {
  const [pages, setPages] = useState<any[]>(),
    [error, setError] = useState("");
  const pins = useWorkspace((s) => s.pins);
  const followed = pins.filter((p) => p.startsWith("issue:")).map((p) => p.slice(6));
  const revision = useWorkspace((s) => s.revision);
  useEffect(() => {
    if (!me) return;
    const ac = new AbortController();
    all(
      "Composition?action-owner-done=" +
        encodeURIComponent(ownerSystem(me) + "|false") +
        "&status=final,amended&category:not=archived&_elements=id,title,extension",
      ac.signal,
    )
      .then(setPages)
      .catch((e) => {
        if (!ac.signal.aborted) setError(e.message);
      });
    return () => ac.abort();
  }, [me, revision]);
  const items = pages?.flatMap((p) =>
    actionsOf(p)
      .filter((a) => a.owner === me && !a.done)
      .map((a) => ({ ...a, page: p })),
  );
  return (
    <div className="home-grid inbox-grid">
      <div>
        <section className="pulse">
          <h2>Open issues assigned to me</h2>
          <IssueRows
            query="assignee = currentUser() AND done = false ORDER BY updated DESC"
            columns={["key", "summary", "status", "updated"]}
            limit={20}
          />
        </section>
        <section className="pulse">
          <h2>Issues I follow</h2>
          {followed.length ? (
            <IssueRows
              query={"key IN (" + followed.join(",") + ") ORDER BY updated DESC"}
              columns={["key", "summary", "status", "updated"]}
              limit={20}
            />
          ) : (
            <p className="muted">Use the eye beside an issue key to see its latest updates here.</p>
          )}
        </section>
      </div>
      <aside>
        <section className="pulse">
          <h2>Action items on published pages</h2>
          {error ? (
            <p role="alert">{error}</p>
          ) : !items ? (
            <span className="spinner" />
          ) : items.length ? (
            items.map((a) => (
              <p key={a.page.id + a.id}>
                <Link to={pageUrl(a.page)}>{a.text}</Link>{" "}
                <small>
                  {a.page.title} {a.due}
                </small>
              </p>
            ))
          ) : (
            <p className="muted">No open page actions assigned to you.</p>
          )}
        </section>
      </aside>
    </div>
  );
}
