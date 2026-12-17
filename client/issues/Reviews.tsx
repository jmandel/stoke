import { useState } from "react";
import { ArrowRight, ClipboardList, FileClock, X } from "lucide-react";
import { groupedReviews, type ScopeVersion, type ReviewRound } from "../../src/workflow/review";
import { reviewAccess } from "./reviewAccess";
import { taskToIssue, type Issue } from "../../src/model";
import { read, write } from "../api";
import { useData } from "../useData";
import { Link, identify, notify, useWorkspace } from "../workspace";
import { IssuePage } from "../process/PageIssues";
import { Markdown } from "../Markdown";
import { useDirectory } from "./useDirectory";
import { Sheet } from "./tools";
import { State } from "./Issues";
import { field, viewPath } from "./query";

function ScopeButton({ scope, label = "View submitted scope" }: { scope: ScopeVersion; label?: string }) {
  const [open, show] = useState(false);
  return (
    <>
      <button className="button small" onClick={() => show(true)} type="button">
        <FileClock />
        {label}
      </button>
      {open && (
        <Sheet width={730} className="iq-form-sheet" title={"Scope statement · Version " + scope.version} close={() => show(false)}>
          <SubmittedScope scope={scope} />
        </Sheet>
      )}
    </>
  );
}
function SubmittedScope({ scope }: { scope: ScopeVersion }) {
  const d = useDirectory();
  const { data: issue, error } = useData(scope.uri, async (signal) => {
    const task = taskToIssue(await read(scope.uri, signal));
    if (task.id !== scope.id || task.versionId !== scope.version || task.type !== "project-scope-statement")
      throw Error("The submitted scope version could not be verified.");
    return task;
  });
  if (error) return <p role="alert">{error}</p>;
  if (!issue) return <div className="spinner" />;
  return (
    <section className="iq-scope-read">
      <div className="iq-line">
        <b className="mono">{issue.key}</b>
        <State i={issue} />
        <span className="iq-spacer" />
        <Link to={"/browse/" + issue.key}>
          Current issue <ArrowRight />
        </Link>
      </div>
      <h2>{issue.summary}</h2>
      <p className="muted">
        {field(issue, "space", d)} · {new Date(issue.updated).toLocaleString()}
      </p>
      <IssuePage task={issue.raw} />
      <Markdown text={issue.description || "No scope description recorded."} />
      {Object.entries(issue.fields).map(([key, values]) => (
        <p key={key}>
          <b>{d.trackers.find((t) => t.id === issue.tracker)?.fields.find((f) => f.key === key)?.name || key}</b> {values.join(", ")}
        </p>
      ))}
      <a className="iq-more" href={"/fhir/" + scope.uri} target="_blank" rel="noreferrer">
        View submitted Task
      </a>
    </section>
  );
}

export function ReviewContext({ issue }: { issue: Issue }) {
  const review = reviewAccess(issue, useDirectory());
  if (!review) return null;
  const { round } = review;
  return (
    <div className="iq-reviewed-scope">
      <div className="iq-line">
        <b>{review.label} · {review.recipient}</b>
        <span className="iq-spacer" />
        {round && <ScopeButton scope={round.scope} label={"View scope · Version " + round.scope.version} />}
      </div>
      {review.reason && <p>{review.reason}</p>}
      {round && <p>{round.question}</p>}
    </div>
  );
}

function RequestRound({ issue, seed, close }: { issue: Issue; seed?: ReviewRound; close: () => void }) {
  const d = useDirectory();
  const [token] = useState(() => crypto.randomUUID());
  const [selected, choose] = useState<string[]>(() => seed?.groups.map((g) => g.id) ?? []);
  const [query, search] = useState("");
  const [due, setDue] = useState("");
  const [question, edit] = useState(seed?.question ?? "");
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  const scope = { uri: "Task/" + issue.id + "/_history/" + issue.versionId, id: issue.id, version: issue.versionId! };
  const options = d.spaces
    .filter((s) => (s.key + " " + s.name).toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));
  const toggle = (id: string) => choose((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id]));
  async function request() {
    if (busy || !selected.length || !question.trim() || !d.me) return;
    wait(true);
    fail("");
    try {
      await write("POST", "Task/$create", {
        resourceType: "Parameters",
        parameter: [
          { name: "reviewRound", valueUuid: "urn:uuid:" + token },
          { name: "reviewScope", valueUri: scope.uri },
          { name: "reviewQuestion", valueString: question.trim() },
          ...(due ? [{ name: "reviewDue", valueDate: due }] : []),
          ...selected.map((id) => ({ name: "reviewGroup", valueReference: { reference: "Group/" + id } })),
        ],
      });
      if (d.me !== useWorkspace.getState().me) return;
      notify("Review requested from " + selected.length + (selected.length === 1 ? " group" : " groups"));
      d.refresh();
      close();
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      width={650}
      title="Start review round"
      className="iq-round-form"
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="iq-line">
        <b className="mono">{issue.key}</b>
        <span className="iq-spacer" />
        <ScopeButton scope={scope} label={"Check scope · Version " + issue.versionId} />
      </div>
      <small>Each group gets its own approval request for this version. Later edits stay separate.</small>
      <label>
        Review question
        <textarea
          className="input"
          rows={3}
          value={question}
          disabled={busy}
          onChange={(e) => edit(e.target.value)}
          placeholder="What should each group review?"
        />
      </label>
      <label>
        Due date (optional)
        <input className="input" type="date" value={due} disabled={busy} onChange={e=>setDue(e.target.value)} />
      </label>
      <label>
        Work groups
        <input
          className="input"
          type="search"
          value={query}
          placeholder="Find a space by name or key"
          onChange={(e) => search(e.target.value)}
        />
      </label>
      {!!selected.length && (
        <div className="iq-roster">
          {selected.map((id) => {
            const group = d.spaces.find((s) => s.id === id);
            return (
              <button key={id} disabled={busy} title={"Remove " + (group?.name || id)} onClick={() => toggle(id)}>
                {group?.key || id}
                <X />
              </button>
            );
          })}
        </div>
      )}
      <div className="iq-group-options">
        {options.map((s) => (
          <label key={s.id}>
            <input type="checkbox" checked={selected.includes(s.id)} onChange={() => toggle(s.id)} disabled={busy} />
            <b>{s.key}</b>
            {s.name}
          </label>
        ))}
        {!options.length && <p className="muted">No matching groups.</p>}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="iq-actions">
        <span>{selected.length} selected</span>
        <button className="button quiet" disabled={busy} onClick={close}>
          Cancel
        </button>
        <button className="button primary" disabled={!selected.length || !question.trim() || busy || !d.me} onClick={request}>
          {busy ? "Requesting…" : "Send requests"}
        </button>
      </div>
    </Sheet>
  );
}

type Grouped = ReturnType<typeof groupedReviews>["rounds"][number];
export function Rounds({ issue, rounds }: { issue: Issue; rounds: Grouped[] }) {
  const [draft, start] = useState<{ issue: Issue; seed?: ReviewRound }>();
  async function open(seed?: ReviewRound) {
    if (await identify()) start({ issue, seed });
  }
  return (
    <>
      <div className="iq-line">
        <h3>Work group reviews</h3>
        <span className="iq-spacer" />
        <button className="button small" disabled={!issue.versionId} onClick={() => open()}>
          <ClipboardList />
          Start review round
        </button>
      </div>
      {draft && <RequestRound {...draft} close={() => start(undefined)} />}
      {rounds.map(({ round, requests, created }, index) => {
        const groups = round.groups
          .map((g) => ({ ...g, item: requests.get(g.id) }))
          .sort((a, b) => Number(!!a.item?.done) - Number(!!b.item?.done));
        const pending = groups.filter((g) => !g.item?.done);
        const counts = ["agreed", "disagreed", "opted-out", "done"]
          .map((status) => ({ status, count: groups.filter((g) => g.item?.status === status).length }))
          .filter((x) => x.count);
        return (
          <section key={round.id} className="iq-round">
            <div className="iq-line">
              <b>
                Round {rounds.length - index} · Version {round.scope.version}
              </b>
              <span className="iq-spacer" />
              <small>{new Date(created).toLocaleString()}</small>
            </div>
            <p>{round.question}</p>
            <div className="iq-review-totals">
              <b>
                {groups.length - pending.length} of {groups.length} complete
              </b>
              {!!pending.length && <span>{pending.length} awaiting response</span>}
              {counts.map((c) => (
                <span key={c.status}>
                  {c.count} {c.status.replace("-", " ")}
                </span>
              ))}
            </div>
            <div className="iq-linked-rows">
              {groups.map((g) =>
                g.item ? (
                  <Link key={g.id} className="iq-linked-row" to={"/browse/" + g.item.key}>
                    <span className="mono">{g.item.key}</span>
                    <span>{g.name}{g.item.due && <small> · Due {g.item.due}</small>}</span>
                    <State i={g.item} />
                  </Link>
                ) : (
                  <p key={g.id}>{g.name} · Request unavailable</p>
                ),
              )}
            </div>
            <div className="iq-line">
              <ScopeButton scope={round.scope} />
              <button className="button small quiet" onClick={() => open(round)}>
                Reuse roster
              </button>
              <span className="iq-spacer" />
              <Link
                className="iq-more"
                to={viewPath("key IN (" + [...requests.values()].map((i) => i.key).join(", ") + ")", ["key", "space", "status", "updated"])}
              >
                Open issues
              </Link>
            </div>
          </section>
        );
      })}
    </>
  );
}
