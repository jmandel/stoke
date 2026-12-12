import { memo, useMemo, useState } from "react";
import { ArrowLeft, ArrowUpRight, Clock3, FileText, Plus, Search } from "lucide-react";
import { Link, go, notify, useWorkspace } from "../workspace";
import { all, read, write } from "../api";
import { Markdown } from "../Markdown";
import type { Issue } from "../../src/model";
import { taskToIssue } from "../../src/model";
import type { Page } from "../../src/wiki/model";
import { compositionToPage } from "../../src/wiki/model";
import type { Kind } from "../../src/review/model";
import {
  accounts,
  workingGroups,
  stages,
  types,
  optionsFor,
  role,
  f,
  pageIdOf,
  reviewSearch,
  REVIEW,
  TSC,
} from "../../src/review/model";
import type { Report } from "../../src/review/track";
import { trackPage, trackAuthor, reportProblem } from "../../src/review/track";
import { Account, Field, useData, Wait, date } from "./common";

const url = (r: Issue) => "/reviews?key=" + r.key;
const name = (r: Issue) => types[r.type as Kind];
const title = (r: Issue) => r.summary.replace(name(r) + " · ", "");
const open = (r: Issue) => !r.done || !!optionsFor(r).length;
const roots = (rows: Issue[]) => rows.filter((r) => !r.parent);
const children = (rows: Issue[], r: Issue) => rows.filter((x) => x.parent === r.id);
const expired = (r: Issue) => r.status === "poll" && Date.parse(f(r, "deadline")) <= Date.now();
function pending(rows: Issue[], r: Issue) {
  return open(r) && !expired(r) ? children(rows, r).filter((x) => x.status === "requested") : [];
}
function useQueue(enabled = true, pageId = "") {
  return useData(enabled ? "queue" + pageId : "", async (signal) =>
    (
      await all(
        reviewSearch +
          (pageId ? "&focus=Composition/" + pageId : "") +
          "&_elements=identifier,code,status,extension,businessStatus,focus,partOf,lastModified,owner,requester,description,authoredOn" +
          (pageId ? "" : ",note"),
        signal
      )
    )
      .map(taskToIssue)
      .filter((r) => r.tracker === REVIEW)
      .sort((a, b) => b.updated.localeCompare(a.updated))
  );
}
function Status({ r }: { r: Issue }) {
  return (
    <span
      className={
        "pc-status " +
        (r.status === "returned" || r.status === "negative" || r.status === "disagreed"
          ? "changes"
          : open(r)
          ? "active"
          : "")
      }
    >
      {open(r) ? <Clock3 size={14} /> : r.status === "returned" ? <ArrowLeft size={14} /> : null}
      {stages[r.status]}
    </span>
  );
}
export function PageReview({ page }: { page: Page }) {
  const enabled =
    useWorkspace((s) => s.trackers.some((t) => t.id === REVIEW)) &&
    page.type === "wiki-page" &&
    !page.draftOf &&
    !page.home;
  const me = useWorkspace((s) => s.me);
  const { data } = useQueue(enabled, page.id);
  if (!enabled) return null;
  const items = roots(data || []).filter((r) => pageIdOf(r) === page.id);
  const track = trackPage(page);
  if (!track && !items.length && !page.authors.includes(me) && page.publishedBy !== me) return null;
  const base = "/reviews?page=" + page.id;
  const available = (kind: Kind) => !items.some((r) => blocks(r, kind, page));
  return (
    <div className="pc-strip">
      {items
        .filter((x, i) => items.findIndex((o) => o.type === x.type) === i)
        .map((r) => (
          <Link to={url(r)} key={r.id}>
            {name(r)} · v{f(r, "revision")} <Status r={r} />
          </Link>
        ))}
      {(!track || available("track")) && (
        <Link className="button small" to={base + (track ? "&kind=track" : "")}>
          <FileText size={15} />
          {track ? "Submit proposal" : "Request review"}
        </Link>
      )}
      {track && available("report") && (
        <Link className="button small" to={base + "&kind=report"}>
          Report results
        </Link>
      )}
    </div>
  );
}
export default function Reviews() {
  const href = useWorkspace((s) => s.href);
  const q = new URL(href, location.origin).searchParams;
  const key = q.get("key"),
    page = q.get("page");
  const { data, error } = useQueue();
  const target = data?.find((r) => r.key === key);
  const item = target?.parent ? data?.find((r) => r.id === target.parent) : target;
  return (
    <div className="pc-screen">
      <div className="pc-top">
        {key || page ? (
          <Link to="/reviews">
            <ArrowLeft size={15} /> Review queue
          </Link>
        ) : (
          <span className="eyebrow">Governance</span>
        )}
        <Account options={accounts} />
      </div>
      {!data ? (
        <Wait error={error} />
      ) : key ? (
        item ? (
          <Detail key={item.id} r={item} rows={data} />
        ) : (
          <p>Review not found.</p>
        )
      ) : page ? (
        <Request key={href} id={page} kind={q.get("kind") || ""} rows={data} />
      ) : (
        <Queue rows={data} />
      )}
    </div>
  );
}
function Queue({ rows }: { rows: Issue[] }) {
  const me = useWorkspace((s) => s.me);
  const [tab, choose] = useState("All"),
    [query, find] = useState(""),
    [kind, setKind] = useState("");
  const index = useMemo(() => {
    const headings = roots(rows).sort((a, b) => Number(open(b)) - Number(open(a)));
    return headings.map((r) => ({
      r,
      text: [
        r.summary,
        r.key,
        f(r, "sponsor"),
        f(r, "question"),
        stages[r.status],
        ...children(rows, r).map((x) => role(x.assignee)),
      ]
        .join(" ")
        .toLowerCase(),
    }));
  }, [rows]);
  const needle = query.toLowerCase();
  const list = index.filter(({ r, text }) => (!kind || r.type === kind) && text.includes(needle)).map((x) => x.r);
  const tabs: Record<string, Issue[]> = {
    All: list,
    "Awaiting me": list.filter(
      (r) => open(r) && (r.assignee === me || pending(rows, r).some((x) => x.assignee === me))
    ),
    "In progress": list.filter(open),
    Completed: list.filter((r) => !open(r)),
  };
  return (
    <>
      <div className="pc-top">
        <h1>Reviews</h1>
        <Link className="button primary" to="/reviews?page=new">
          <Plus size={16} />
          New request
        </Link>
      </div>
      <div className="pc-tabs">
        {Object.entries(tabs).map(([t, items]) => (
          <button aria-pressed={tab === t} key={t} onClick={() => choose(t)}>
            {t} <span>{items.length}</span>
          </button>
        ))}
      </div>
      <div className="pc-filter">
        <Search size={16} />
        <input
          type="search"
          aria-label="Find review"
          placeholder="Find a request, sponsor or reviewer"
          value={query}
          onChange={(e) => find(e.target.value)}
        />
        <select className="input" aria-label="Review type" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">All review types</option>
          {Object.entries(types).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {tabs[tab].map((r) => (
        <Ticket key={r.id} r={r} rows={rows} />
      ))}
      {!tabs[tab].length && (
        <p className="muted">
          No matching requests. {tab === "Awaiting me" && !me && "Choose a role to see your reviews."}
        </p>
      )}
    </>
  );
}
const Ticket = memo(function Ticket({ r, rows }: { r: Issue; rows: Issue[] }) {
  const replies = children(rows, r),
    n = replies.filter((x) => x.status !== "requested").length;
  return (
    <Link key={r.id} className="pc-ticket" to={url(r)}>
      <span className="mono">{r.key}</span>
      <div>
        <strong>{title(r)}</strong>
        <small>
          {name(r)} · v{f(r, "revision")} · {f(r, "sponsor")}
        </small>
      </div>
      <div>
        <Status r={r} />
        {!!replies.length && (
          <small>
            {n} of {replies.length} replies
          </small>
        )}
      </div>
      <time>{date(r.updated)}</time>
      <ArrowUpRight size={15} />
    </Link>
  );
});
function Detail({ r, rows }: { r: Issue; rows: Issue[] }) {
  const me = useWorkspace((s) => s.me);
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  const replies = children(rows, r);
  const actionable = [r, ...pending(rows, r)].find((x) => x.assignee === me && optionsFor(x).length);
  const close = r.status === "poll" && me === TSC && !pending(rows, r).length;
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget));
    wait(true);
    fail("");
    try {
      await write("POST", "Task/$review", {
        ...data,
        action: close ? "close" : "reply",
        root: r.id,
        target: actionable?.id || r.id,
        version: r.versionId,
      });
      useWorkspace.getState().refresh();
      notify("Decision recorded");
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  const id = pageIdOf(r);
  return (
    <>
      <div className="pc-strip">
        <span className="mono">{r.key}</span>
        {name(r)}
        <Status r={r} />
      </div>
      <h1>{title(r)}</h1>
      <div className="pc-split">
        <div>
          <div className="pc-call">
            <strong>{f(r, "question")}</strong>
            <small>
              Requested by {role(r.reporter)} · {f(r, "sponsor")} · {date(r.created)}
            </small>
          </div>
          <dl className="pc-facts">
            {Object.entries({
              psslink: "PSS",
              release: "Release",
              approval: "WG approval",
              reconciliation: "Reconciliation",
              artifacts: "Tested artifacts",
              systems: "Systems tested",
              results: "Outcomes",
              target: "Target FMM",
              evidence: "Evidence",
              management: "FMG decision",
              answer: "Decision",
            }).map(
              ([k, v]) =>
                f(r, k) && (
                  <div key={k}>
                    <dt>{v}</dt>
                    <dd>{k === "psslink" ? <Link to={"/browse/" + f(r, k)}>{f(r, k)}</Link> : f(r, k)}</dd>
                  </div>
                )
            )}
          </dl>
          <div className="pc-top">
            <h2>Submitted page · v{f(r, "revision")}</h2>
            <Link to={"/pages/" + id + "?version=" + f(r, "revision")}>
              Open version <ArrowUpRight size={14} />
            </Link>
          </div>
          <Markdown text={r.description || ""} />
        </div>
        <aside>
          {(actionable || close) && (
            <form key={me + r.versionId} onSubmit={submit} className="pc-box">
              <h2>{close ? "Close poll" : "Your response"}</h2>
              {actionable &&
                optionsFor(actionable).map((k) => (
                  <label key={k} className="pc-choice">
                    <input type="radio" required name="answer" value={k} />
                    {stages[k]}
                  </label>
                ))}
              {close && <p>In this exercise, publication needs unanimous approval.</p>}
              <Field name="evidence" title="Reason or evidence" />
              {error && <p role="alert">{error}</p>}
              <button className="button primary" disabled={busy}>
                {close ? "Close poll" : "Record response"}
              </button>
            </form>
          )}
          {open(r) && !close && !actionable && (
            <div className="pc-call">
              <small>Waiting for</small>
              <strong>
                {pending(rows, r)
                  .map((x) => role(x.assignee))
                  .join(", ") || role(r.assignee)}
              </strong>
            </div>
          )}
          {r.status === "returned" &&
            !rows.some(
              (x) =>
                !x.parent &&
                x.type === r.type &&
                pageIdOf(x) === id &&
                Number(f(x, "round")) > Number(f(r, "round"))
            ) && (
              <Link className="button" to={"/reviews?page=" + id + "&kind=" + r.type}>
                Revise request
              </Link>
            )}
          {!!replies.length && (
            <>
              <h2>
                Responses · {replies.filter((x) => x.status !== "requested").length}/{replies.length}
              </h2>
              {f(r, "deadline") && <small>Poll deadline · {new Date(f(r, "deadline")).toLocaleString()}</small>}
              {replies.map((x) => (
                <div className="pc-entry" key={x.id}>
                  <strong>{role(x.assignee)}</strong>
                  {x.status === "requested" && !pending(rows, r).includes(x) ? (
                    <span className="muted">No reply</span>
                  ) : (
                    <Status r={x} />
                  )}
                  {f(x, "answer") && <p>{f(x, "answer")}</p>}
                </div>
              ))}
            </>
          )}
          <h2>Activity</h2>
          {r.fields.notice
            ?.slice()
            .reverse()
            .map((n, i) => (
              <div key={i} className="pc-entry">
                <small>{new Date(n.split(" · ")[0]).toLocaleString()}</small>
                {n.split(" · ").slice(1).join(" · ")}
              </div>
            ))}
        </aside>
      </div>
    </>
  );
}
function blocks(r: Issue, k: Kind, page: Page) {
  return (
    r.type === k &&
    (!r.done || (f(r, "revision") === page.versionId && !(k === "report" && r.status === "returned")))
  );
}
function Request({ id, kind, rows }: { id: string; kind: string; rows: Issue[] }) {
  const me = useWorkspace((s) => s.me);
  const { data: p, error } = useData(id === "new" ? "" : "page" + id, async (signal) => {
    if (!/^[a-zA-Z0-9.-]{1,64}$/.test(id) || id === "." || id === "..") throw Error("Invalid page ID.");
    const page = compositionToPage(await read("Composition/" + id, signal));
    if (page.type !== "wiki-page" || page.draftOf || !["amended", "final"].includes(page.status))
      throw Error("A published page is required.");
    return page;
  });
  const [busy, wait] = useState(false),
    [problem, fail] = useState("");
  const track = !!p && trackPage(p);
  const kinds: Kind[] = track ? ["track", "report"] : ["ig", "pss", "publication"];
  const k = kinds.find((t) => t === kind) || kinds[0];
  if (id === "new")
    return (
      <div className="pc-compose">
        <h1>New request</h1>
        <p>Use a published page. Reviewers will see its current version even if the page changes.</p>
        <form
          className="pc-box"
          onSubmit={(e) => {
            e.preventDefault();
            const text = String(new FormData(e.currentTarget).get("source")).trim();
            const match = text.match(/(?:^|\/pages\/)([a-zA-Z0-9.-]{1,64})(?:[?#].*)?$/);
            if (!match) return fail("Enter a Stoke page URL or page ID.");
            go("/reviews?page=" + match[1]);
          }}
        >
          <Field title="Page link or ID" name="source" short />
          {problem && <p role="alert">{problem}</p>}
          <button className="button primary">Continue</button>
        </form>
        <p>Or open a page you wrote and choose Request review.</p>
        <Link to="/reviews?page=review-home-monitoring">Explore the home monitoring example →</Link>
      </div>
    );
  if (!p) return <Wait error={error} />;
  const prior = roots(rows).filter((r) => r.type === k && pageIdOf(r) === p.id);
  const conflict = prior.find((r) => blocks(r, k, p));
  const can = track ? trackAuthor(p, me) : p.authors.includes(me) || p.publishedBy === me;
  async function send(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const text = (n: string) => String(form.get(n) || "").trim();
    const report: Report = {
      artifacts: text("artifacts"),
      systems: text("systems"),
      results: text("results"),
      target: text("target"),
      evidence: text("evidence"),
    };
    if (k === "report" && reportProblem(report)) return fail(reportProblem(report)!);
    if (k === "pss" && !form.has("groups")) return fail("Select at least one work group.");
    wait(true);
    fail("");
    try {
      const out = await write("POST", "Task/$review", {
        action: "submit",
        page: id,
        revision: p!.versionId,
        kind: k,
        question: text("question"),
        sponsor: text("sponsor"),
        groups: form.getAll("groups"),
        release: text("release"),
        psslink: text("psslink"),
        approval: text("approval"),
        reconciliation: text("reconciliation"),
        report: k === "report" ? report : undefined,
      });
      const task = out.entry?.[0]?.resource || (await read("Task/" + out.entry[0].response.location.split("/")[1]));
      useWorkspace.getState().refresh();
      notify("Request sent");
      go(url(taskToIssue(task)));
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="pc-compose">
      <h1>New request</h1>
      <div className="pc-tabs">
        {kinds.map((t) => (
          <button aria-pressed={t === k} key={t} onClick={() => go("/reviews?page=" + id + "&kind=" + t)}>
            {types[t]}
          </button>
        ))}
      </div>
      <div className="pc-call">
        <small>Published page · v{p.versionId}</small>
        <Link to={"/pages/" + p.id}>{p.title} ↗</Link>
      </div>
      {conflict ? (
        <p>
          {conflict.done ? "Publish a new version before submitting again." : "This request is already open."}{" "}
          <Link to={url(conflict)}>View {conflict.key}</Link>
        </p>
      ) : !can ? (
        <p>
          {track
            ? "Choose the track lead. The project lead can act for imported tracks."
            : "Only a page author or publisher can submit. Choose their account to continue."}
        </p>
      ) : (
        <form onSubmit={send}>
          <Field name="sponsor" title="Sponsoring work group" short max={120} value={fIf(prior[0], "sponsor")} />
          <Field name="question" title="What should reviewers decide?" value={fIf(prior[0], "question")} />
          {k === "ig" && <Field name="psslink" title="PSS issue key" short optional hint="For example, PSS-123" />}
          {k === "pss" && (
            <>
              <h2>Invite work groups</h2>
              {workingGroups.map(([id, label]) => (
                <label key={id} className="pc-choice">
                  <input type="checkbox" name="groups" value={id} defaultChecked />
                  {label}
                </label>
              ))}
            </>
          )}
          {k === "publication" && (
            <>
              <Field title="Release" name="release" max={120} short />
              <Field title="Work group approval" name="approval" />
              <Field title="Ballot reconciliation" name="reconciliation" />
            </>
          )}
          {k === "report" && (
            <>
              <Field title="Tested artifacts" name="artifacts" value={fIf(prior[0], "artifacts")} />
              <Field
                title="Systems tested"
                name="systems"
                hint="One per line. This exercise asks for three independent systems at FMM 2 or higher."
                value={fIf(prior[0], "systems")}
              />
              <Field title="Test outcomes" name="results" value={fIf(prior[0], "results")} />
              <label className="pc-field">
                Target FMM
                <select name="target" className="input" defaultValue={fIf(prior[0], "target")}>
                  {[0, 1, 2, 3, 4, 5].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              <Field
                title="Maturity evidence"
                name="evidence"
                hint="Required for FMM 2 or higher"
                value={fIf(prior[0], "evidence")}
              />
            </>
          )}
          {problem && <p role="alert">{problem}</p>}
          <button className="button primary" disabled={busy}>
            Send to {k === "track" ? "event staff" : k === "pss" ? "work groups" : "FMG"}
          </button>
        </form>
      )}
    </div>
  );
}
const fIf = (r: Issue | undefined, k: string) => (r ? f(r, k) : undefined);
