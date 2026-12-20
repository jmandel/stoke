import { pageUrl } from "../src/wiki/urls";
import React, { useEffect, useState } from "react";
import { Link, go, identify, useWorkspace } from "./workspace";
import { all, read } from "./api";
import { actionsOf, ownerSystem } from "../src/blocks/checklist";
import { Requests } from "./Requests";
import { Mentions } from "./Mentions";
import { IssueRows } from "./issues/Issues";
import { Tabs } from "./ui/Tabs";

export function WorkInbox({ me }: { me: string }) {
  const params = new URL(
    useWorkspace((s) => s.href),
    location.origin,
  ).searchParams;
  const rawView = params.get("view");
  const revision = useWorkspace((s) => s.revision);
  const pins = useWorkspace((s) => s.pins);
  const followedCount = pins.filter((p) => p.startsWith("issue:")).length;
  const [counts, setCounts] = useState<{ mentions?: number; work?: number }>({});

  useEffect(() => {
    if (!me) {
      setCounts({});
      return;
    }
    const ac = new AbortController();
    const who = "Practitioner/" + me;
    Promise.all([
      read("Communication?recipient=" + who + "&_summary=count", ac.signal).catch(() => ({ total: 0 })),
      read(
        "Composition?mentioned=" + who + "&status=final,amended&category:not=archived&_summary=count",
        ac.signal,
      ).catch(() => ({ total: 0 })),
      read("Task?owner=" + who + "&status:not=completed,cancelled,rejected&_summary=count", ac.signal).catch(() => ({
        total: 0,
      })),
      read(
        "Composition?action-owner-done=" +
          encodeURIComponent(ownerSystem(me) + "|false") +
          "&status=final,amended&category:not=archived&_summary=count",
        ac.signal,
      ).catch(() => ({ total: 0 })),
    ]).then(([commentMentions, pageMentions, openIssues, openActions]) => {
      if (ac.signal.aborted) return;
      const mentionTotal = (commentMentions?.total ?? 0) + (pageMentions?.total ?? 0);
      const workTotal = (openIssues?.total ?? 0) + (openActions?.total ?? 0) + followedCount;
      setCounts({ mentions: mentionTotal, work: workTotal });
    });
    return () => ac.abort();
  }, [me, revision, followedCount]);

  // When landing on /inbox without an explicit ?view= and "My work" is empty while Mentions has items,
  // open Mentions directly so signed-in users immediately see their @mentions.
  useEffect(() => {
    if (!me || rawView) return;
    if (counts.work === 0 && (counts.mentions ?? 0) > 0) {
      go("/inbox?view=mentions", true);
    }
  }, [me, rawView, counts.work, counts.mentions]);

  const mentions = rawView === "mentions";
  const requests = rawView === "requests";
  const myWork = !mentions && !requests;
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
          <Tabs ariaLabel="Inbox">
            <Link replace to="/inbox?view=work" aria-current={myWork ? "page" : undefined}>
              My work
              {counts.work ? <span className="ui-badge">{counts.work}</span> : null}
            </Link>
            <Link replace to="/inbox?view=requests" aria-current={requests ? "page" : undefined}>
              Requests
            </Link>
            <Link replace to="/inbox?view=mentions" aria-current={mentions ? "page" : undefined}>
              Mentions
              {counts.mentions ? <span className="ui-badge">{counts.mentions}</span> : null}
            </Link>
          </Tabs>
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
            empty="Nothing assigned to you."
          />
        </section>
        <section className="pulse">
          <h2>Issues I follow</h2>
          {followed.length ? (
            <IssueRows
              query={"key IN (" + followed.join(",") + ") ORDER BY updated DESC"}
              columns={["key", "summary", "status", "updated"]}
              limit={20}
              empty="No followed issues found."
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
