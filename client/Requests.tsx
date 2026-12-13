import { useEffect, useState } from "react";
import { ArrowUpRight, Inbox, Send, Users } from "lucide-react";
import { taskToIssue, type Issue } from "../src/model";
import { reviewOf } from "../src/workflow/review";
import { isFillForm } from "../src/forms/requests";
import { onNotice, watchKind } from "../src/live/client";
import { all } from "./api";
import { Link, go } from "./workspace";
import { useData } from "./useData";
import { useDirectory } from "./issues/useDirectory";
import { field, user } from "./issues/query";

const scopes = [
  ["received", "For me", Inbox],
  ["groups", "Work groups", Users],
  ["sent", "Sent by me", Send],
] as const;
type Scope = (typeof scopes)[number][0];
const href = (scope: Scope, group = "") =>
  "/inbox?view=requests&scope=" + scope + (group ? "&group=" + encodeURIComponent(group) : "");

function recipientGroup(i: Issue) {
  if (i.type !== "pss-approval") return;
  const round = reviewOf(i.raw);
  if (round) return round.groups.find((g) => g.id === i.space)?.id;
  return i.space && i.space !== "jira-other" ? i.space : undefined;
}

async function requests(me: string, scope: Scope, signal: AbortSignal) {
  const query =
    scope === "groups"
      ? "code=pss-approval&business-status=review"
      : "code=fill-form,pss-approval&" + (scope === "sent" ? "requester" : "owner") + "=Practitioner/" + me;
  const list = (await all("Task?" + query + "&_sort=-modified&_count=100&_include=Task:part-of", signal)).map(
    taskToIssue,
  );
  const projects = new Map(list.filter((i) => i.type === "project-scope-statement").map((i) => [i.id, i]));
  const rows = list.filter((i) => {
    if (i.type !== "pss-approval" && !isFillForm(i.raw)) return false;
    if (scope === "groups") return !i.done && i.type === "pss-approval";
    if (scope === "received") return i.assignee === me;
    // A legacy reporter on its own is not evidence of who sent an approval request.
    return i.reporter === me && (isFillForm(i.raw) || !!reviewOf(i.raw));
  });
  return { rows, projects };
}

function RequestRow({ issue: i, scope, project }: { issue: Issue; scope: Scope; project?: Issue }) {
  const d = useDirectory();
  const round = reviewOf(i.raw);
  const form = isFillForm(i.raw);
  const group = recipientGroup(i);
  const recipient = form
    ? user(d, i.assignee)
    : round?.groups.find((g) => g.id === group)?.name ||
      d.spaces.find((s) => s.id === group)?.name ||
      "Group unspecified";
  const subject = round?.question || i.summary;
  const context = project
    ? project.key + " · " + project.summary
    : round
      ? i.summary
      : form
        ? "Form response"
        : "PSS approval";
  return (
    <Link className="request-row" to={"/browse/" + i.key}>
      <span className="request-key mono">{i.key}</span>
      <span className="request-subject">
        <strong>{subject}</strong>
        <small>
          {context}
          {round ? " · Submitted v" + round.scope.version : ""}
          {scope === "received" && i.reporter
            ? " · " + (round || form ? "From " : "Reported by ") + user(d, i.reporter)
            : ""}
        </small>
      </span>
      <span>
        {recipient}
        {!form && <small>{i.assignee ? user(d, i.assignee) : "Unassigned"}</small>}
      </span>
      <span>
        <span>{field(i, "status", d)}</span>
        <small>{i.due ? "Due " + i.due : "No due date"}</small>
      </span>
      <time title={new Date(i.updated).toLocaleString()} dateTime={i.updated}>
        Updated {new Date(i.updated).toLocaleDateString(undefined, { dateStyle: "medium" })}
      </time>
    </Link>
  );
}

export function Requests({ me, params }: { me: string; params: URLSearchParams }) {
  const d = useDirectory();
  const scope = scopes.find(([key]) => key === params.get("scope"))?.[0] ?? "received";
  const group = params.get("group") ?? "";
  const [refresh, update] = useState(0);
  const [showCompleted, include] = useState(false);
  const [filter, setFilter] = useState("");
  useEffect(() => {
    let timer: number;
    const stop = watchKind("issue");
    const off = onNotice((n) => {
      if (n.slot !== "gap" && !(n.slot === "kind" && n.refs.some((x) => x.startsWith("Task/")))) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => update((i) => i + 1), 300);
    });
    return () => {
      stop();
      off();
      clearTimeout(timer);
    };
  }, []);
  const { data, error } = useData("requests-" + scope, (s) => requests(me, scope, s), String(refresh));
  const groups = new Set(data?.rows.map(recipientGroup));
  const groupOptions = d.spaces.filter((s) => groups.has(s.id) || s.id === group);
  const needle = filter.trim().toLowerCase();
  const rows = data?.rows.filter((i) => {
    if (scope === "groups" && group && (recipientGroup(i) ?? "unknown") !== group) return false;
    if (!showCompleted && i.done) return false;
    if (!needle) return true;
    const project = data.projects.get(i.parent ?? "");
    return [
      i.key,
      i.summary,
      project?.key,
      project?.summary,
      reviewOf(i.raw)?.question,
      user(d, i.assignee),
      user(d, i.reporter),
      field(i, "status", d),
      d.spaces.find((s) => s.id === recipientGroup(i))?.name,
    ]
      .join(" ")
      .toLowerCase()
      .includes(needle);
  });
  return (
    <section className="requests">
      <div className="heading">
        <nav className="request-scopes" aria-label="Request direction">
          {scopes.map(([value, title, Icon]) => (
            <Link key={value} aria-current={scope === value ? "page" : undefined} to={href(value)}>
              <Icon size={15} />
              {title}
            </Link>
          ))}
        </nav>
        <Link className="text-link push" to="/reviews">
          PSS by project <ArrowUpRight size={14} />
        </Link>
      </div>
      <div className="request-controls">
        <input
          type="search"
          className="input"
          aria-label="Filter requests"
          placeholder="Filter requests…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {scope === "groups" ? (
          <select
            aria-label="Receiving group"
            className="input"
            value={group}
            onChange={(e) => go(href("groups", e.target.value))}
          >
            <option value="">All groups</option>
            {groupOptions.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
            <option value="unknown">Group unspecified</option>
          </select>
        ) : (
          <label>
            <input type="checkbox" checked={showCompleted} onChange={(e) => include(e.target.checked)} /> Include
            completed
          </label>
        )}
        {rows && (
          <small role="status">
            {rows.length} {rows.length === 1 ? "request" : "requests"}
          </small>
        )}
      </div>
      {scope === "groups" && (
        <p className="muted">
          Open PSS approvals, including unassigned requests. Group unspecified means the import has no confirmed
          recipient.
        </p>
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : !rows ? (
        <span className="spinner" />
      ) : rows.length ? (
        rows.map((i) => <RequestRow key={i.id} issue={i} scope={scope} project={data?.projects.get(i.parent ?? "")} />)
      ) : (
        <p className="muted">
          {filter
            ? "No matches."
            : scope === "groups"
              ? "No open PSS approvals for this group."
              : scope === "sent"
                ? "No matching form or work group requests sent by you."
                : "No matching form or PSS requests assigned to you."}
        </p>
      )}
    </section>
  );
}
