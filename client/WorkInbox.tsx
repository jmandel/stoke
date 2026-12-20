import { pageUrl } from "../src/wiki/urls";
import React, { useEffect, useState } from "react";
import { Link, go, identify, useWorkspace } from "./workspace";
import { all, read } from "./api";
import { actionsOf, ownerSystem } from "../src/blocks/checklist";
import { SYS_ISSUE_KEY } from "../src/model";
import { Requests } from "./Requests";
import { Mentions } from "./Mentions";
import { IssueRows } from "./issues/Issues";
import { Tabs } from "./ui/Tabs";

function assignedActions(pages: any[], me: string) {
  return pages.flatMap((page) =>
    actionsOf(page)
      .filter((a) => a.owner === me && !a.done)
      .map((a) => ({ ...a, page })),
  );
}

type Actions = { items?: ReturnType<typeof assignedActions>; error?: string };

async function issueCount(who: string, followed: string[], signal: AbortSignal) {
  const path = "Task?owner=" + who + "&status:not=completed,cancelled,rejected";
  if (!followed.length) return (await read<{ total?: number }>(path + "&_summary=count", signal)).total;
  // A followed issue can also appear in the assigned section.
  const assigned = await all(path + "&_elements=id,identifier", signal);
  const keys = new Set(followed);
  for (const task of assigned) {
    keys.add(task.identifier?.find((i: { system: string }) => i.system === SYS_ISSUE_KEY)?.value ?? task.id);
  }
  return keys.size;
}

export function WorkInbox({ me }: { me: string }) {
  const params = new URL(
    useWorkspace((s) => s.href),
    location.origin,
  ).searchParams;
  const rawView = params.get("view");
  const revision = useWorkspace((s) => s.revision);
  const pins = useWorkspace((s) => s.pins);
  const followed = React.useMemo(() => pins.filter((p) => p.startsWith("issue:")).map((p) => p.slice(6)), [pins]);
  const query = React.useMemo(() => ({ me, revision, followed }), [me, revision, followed]);
  const [result, setResult] = useState<{
    query: typeof query;
    mentions?: number;
    issues?: number;
    actions?: Actions;
  }>();
  const current = result?.query === query ? result : undefined;
  const actions = current?.actions;
  const mentionsCount = current?.mentions;
  const workCount = current?.issues != null && actions?.items ? current.issues + actions.items.length : undefined;

  useEffect(() => {
    const { me, followed } = query;
    if (!me) return;
    const ac = new AbortController();
    const who = "Practitioner/" + me;
    setResult({ query });
    function update(values: Partial<NonNullable<typeof result>>) {
      if (!ac.signal.aborted) setResult((prev) => ({ ...prev, query, ...values }));
    }
    Promise.all([
      read("Communication?recipient=" + who + "&_summary=count", ac.signal),
      read(
        "Composition?mentioned=" + who + "&status=final,amended&category:not=archived&_summary=count",
        ac.signal,
      ),
    ]).then(([comments, pages]) => {
      if (comments.total != null && pages.total != null) update({ mentions: comments.total + pages.total });
    }).catch(() => {}); // Missing counts stay unknown and cannot trigger a redirect.
    issueCount(who, followed, ac.signal).then((issues) => update({ issues })).catch(() => {});
    all(
      "Composition?action-owner-done=" +
        encodeURIComponent(ownerSystem(me) + "|false") +
        "&status=final,amended&category:not=archived&_elements=id,title,extension",
      ac.signal,
    )
      .then((pages) => update({ actions: { items: assignedActions(pages, me) } }))
      .catch((e) => update({ actions: { error: e.message } }));
    return () => ac.abort();
  }, [query]);

  // When landing on /inbox without an explicit ?view= and "My work" is empty while Mentions has items,
  // open Mentions directly so signed-in users immediately see their @mentions.
  useEffect(() => {
    if (!me || rawView) return;
    if (workCount === 0 && (mentionsCount ?? 0) > 0) {
      go("/inbox?view=mentions", true);
    }
  }, [me, rawView, workCount, mentionsCount]);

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
              {workCount ? <span className="ui-badge">{workCount}</span> : null}
            </Link>
            <Link replace to="/inbox?view=requests" aria-current={requests ? "page" : undefined}>
              Requests
            </Link>
            <Link replace to="/inbox?view=mentions" aria-current={mentions ? "page" : undefined}>
              Mentions
              {mentionsCount ? <span className="ui-badge">{mentionsCount}</span> : null}
            </Link>
          </Tabs>
          {requests ? (
            <Requests key={params.get("scope")} me={me} params={params} />
          ) : mentions ? (
            <Mentions me={me} />
          ) : (
            <Assignments followed={followed} actions={actions} />
          )}
        </>
      )}
    </article>
  );
}
function Assignments({ followed, actions }: { followed: string[]; actions?: Actions }) {
  const { items, error } = actions ?? {};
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
