import type { Action, Proposal, Review, ReviewForm } from "./identityReview";
import React, { useState } from "react";
import { ChevronRight, RefreshCw, Copy, GitMerge, GitBranch, LockKeyhole, Search } from "lucide-react";
import type { User } from "../src/model";
import { useContactAccess, useReviewForm } from "./useContactAccess";
import { useSnapshot } from "./useData";
import { useWorkspace } from "./workspace";
import { Avatar } from "./Avatar";
import {
  advance,
  evidenceKey,
  pin,
  readImpact,
  readReview,
  readPending,
  ReviewError,
  submission,
  submit,
  validId,
} from "./identityReview";

type Command = ReturnType<typeof submission>;
type Open = (id: string) => void;
const messages = {
  requested: "Awaiting review",
  "on-hold": "Evidence requested",
  cancelled: "Withdrawn",
  rejected: "Rejected",
  completed: "Decision recorded",
};
const labels = {
  "merge-people": ["Keep this account", "Possible duplicate"],
  "split-people": ["Current account", "Proposed separate account"],
};
const problem = (error: unknown) =>
  error instanceof ReviewError ? error.message : "Couldn’t verify the response. Please try again.";

export default function IdentityAdmin() {
  const form = useReviewForm(useContactAccess());
  const [view, show] = useState<"pending" | "new" | "lookup" | "case">("pending");
  const [id, setId] = useState("");
  const [revision, refresh] = useState(0);
  const [denied, revoke] = useState(false);
  const open: Open = (key) => {
    setId(key);
    show("case");
    refresh((n) => n + 1);
    window.scrollTo(0, 0);
  };
  return (
    <article className="landing narrow contact-admin identity-admin">
      <div className="heading">
        <div>
          <div className="eyebrow">
            <LockKeyhole size={13} /> Identity stewardship
          </div>
          <h1>Identity reviews</h1>
        </div>
      </div>
      {denied || form === null ? (
        <p role="alert">Only identity stewards can access this page.</p>
      ) : !form ? (
        <p role="status">Checking access…</p>
      ) : (
        <>
          <nav className="pp-tabs" aria-label="Identity reviews">
            <button aria-pressed={view === "pending"} onClick={() => show("pending")}>
              Pending
            </button>
            <button aria-pressed={view === "new"} onClick={() => show("new")}>
              New review
            </button>
            <button aria-pressed={view === "lookup"} onClick={() => show("lookup")}>
              Find a case
            </button>
            {id && (
              <button aria-pressed={view === "case"} onClick={() => open(id)}>
                Last case
              </button>
            )}
          </nav>
          {view === "pending" ? (
            <Pending open={open} revoke={() => revoke(true)} />
          ) : view === "lookup" ? (
            <Lookup open={open} />
          ) : view === "new" ? (
            <File form={form} open={open} revoke={() => revoke(true)} />
          ) : (
            <Case key={revision} id={id} form={form} open={open} revoke={() => revoke(true)} />
          )}
          <p className="contact-scope">
            Only independent identity stewards can review a case. Opening or closing one leaves both accounts,
            sign-in, history and permissions unchanged.
          </p>
        </>
      )}
    </article>
  );
}

function usePrivateSnapshot<T>(key: string, read: (signal: AbortSignal) => Promise<T>, revoke: () => void) {
  return useSnapshot(key, async (signal) => {
    try {
      return await read(signal);
    } catch (error) {
      if (!signal.aborted && error instanceof ReviewError && [401, 403].includes(error.status)) revoke();
      throw error;
    }
  });
}

function Pending({ open, revoke }: { open: Open; revoke: () => void }) {
  const users = useWorkspace((s) => s.users);
  const [revision, refresh] = useState(0);
  const [limit, show] = useState(12);
  const { data, error } = usePrivateSnapshot("pending-reviews-" + revision, readPending, revoke);
  return (
    <section className="identity-queue">
      <div className="identity-actions">
        <h2>Open cases{data?.length ? " · " + data.length : ""}</h2>
        <button className="button small" disabled={!error && !data} onClick={() => refresh((n) => n + 1)}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <p role="status">Checking for open cases…</p>
      ) : !data.length ? (
        <p>No pending cases for you. Choose New review to start one.</p>
      ) : (
        <>
          {data.slice(0, limit).map((row) => {
            const merge = row.action === "merge-people";
            return (
              <button className="identity-row" key={row.id} onClick={() => open(row.id)}>
                <span>
                  <strong>
                    {merge ? <GitMerge size={15} /> : <GitBranch size={15} />}
                    {merge ? "Merge" : "Split"}
                  </strong>
                  <small>{row.amended ? "Attribution recorded" : messages[row.status]}</small>
                </span>
                <span>
                  <strong>{row.people.map((id) => users.get(id)?.name || id).join(" · ")}</strong>
                  <small>{row.people.join(" · ")}</small>
                </span>
                <span>
                  <time dateTime={row.updated.toISOString()}>
                    {row.updated.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                  </time>
                  {!row.current && <small>Source changed</small>}
                </span>
                <ChevronRight size={16} />
              </button>
            );
          })}
          {data.length > limit && (
            <button className="button small" onClick={() => show((n) => n + 12)}>
              Show more cases
            </button>
          )}
        </>
      )}
    </section>
  );
}

function Lookup({ open }: { open: Open }) {
  const [id, input] = useState("");
  const key = id.trim().replace(/^Task\//, "");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (validId(key)) open(key);
      }}
    >
      <label className="contact-field">
        Case ID
        <input
          autoComplete="off"
          className="input"
          placeholder="Task ID from the review"
          value={id}
          onChange={(e) => input(e.target.value)}
        />
      </label>
      <button className="button primary" disabled={!validId(key)}>
        Open case
      </button>
    </form>
  );
}

function Choose({
  label,
  selected,
  exclude,
  pick,
}: {
  label: string;
  selected?: User;
  exclude?: User;
  pick: (user?: User) => void;
}) {
  const users = useWorkspace((s) => s.users);
  const me = useWorkspace((s) => s.me);
  const [text, type] = useState("");
  const q = text
    .toLowerCase()
    .trim()
    .replace(/^practitioner\//, "");
  const matches = q
    ? Array.from(users.values())
        .filter(
          (u) =>
            u.id !== me &&
            u.id !== exclude?.id &&
            (u.name.toLowerCase().includes(q) || u.id.toLowerCase().includes(q))
        )
        .sort((a, b) => Number(b.id.toLowerCase() === q) - Number(a.id.toLowerCase() === q))
        .slice(0, 8)
    : [];
  return (
    <div className="identity-slot">
      {selected ? (
        <>
          <strong>{label}</strong>
          <button
            type="button"
            className="contact-choice"
            onClick={() => {
              pick();
              type("");
            }}
          >
            <Avatar user={selected} size={32} />
            <span>
              {selected.name}
              <small>Practitioner/{selected.id}</small>
            </span>
            Change
          </button>
        </>
      ) : (
        <>
          <label className="contact-field">
            {label}
            <span className="find-field">
              <Search size={16} />
              <input
                placeholder="Name or account ID"
                value={text}
                autoComplete="off"
                onChange={(e) => type(e.target.value)}
              />
            </span>
          </label>
          {q && !matches.length && <p role="status">No other matching accounts.</p>}
          {matches.map((u) => (
            <button key={u.id} type="button" className="paper-row" onClick={() => pick(u)}>
              <Avatar user={u} size={28} />
              <span>
                {u.name}
                <small>Practitioner/{u.id}</small>
              </span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}

type Props = { form: ReviewForm; open: Open; revoke: () => void };
function File({ form, open, revoke, review, lock }: Props & { review?: Review; lock?: (value: boolean) => void }) {
  const prior = review?.submissions.at(-1);
  const [action, choose] = useState<Action>(prior?.action ?? "merge-people");
  const [left, pickLeft] = useState<User>(),
    [right, pickRight] = useState<User>();
  const [evidence, cite] = useState(""),
    [reason, explain] = useState("");
  const [proposal, prepare] = useState<Proposal>();
  const [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const ready = (prior || (left && right)) && !!evidenceKey(evidence) && !!reason.trim();
  async function preview() {
    if (!ready || busy) return;
    wait(true);
    fail("");
    try {
      const [a, b, source] = await Promise.all([
        prior?.left ?? pin("Practitioner/" + left!.id),
        prior?.right ?? pin("Practitioner/" + right!.id),
        pin(evidenceKey(evidence)),
      ]);
      prepare({ action, left: a, right: b, evidence: source, reason });
    } catch (error) {
      if (error instanceof ReviewError && error.status === 401) return revoke();
      fail(problem(error));
    } finally {
      wait(false);
    }
  }
  if (proposal)
    return (
      <section>
        <h2>Check the {action === "merge-people" ? "merge" : "split"} proposal</h2>
        <Pair proposal={proposal} />
        <p>{proposal.evidence}</p>
        <p>{reason}</p>
        <Send
          label={review ? "Submit evidence" : "Open private case"}
          prepare={() => submission(form, proposal, review)}
          open={open}
          revoke={revoke}
          cancel={() => prepare(undefined)}
          lock={lock}
        />
      </section>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void preview();
      }}
    >
      <fieldset className="identity-fields" disabled={busy}>
        {!prior && (
          <>
            <div className="identity-options">
              <button
                type="button"
                aria-label="Review a merge"
                aria-pressed={action === "merge-people"}
                onClick={() => choose("merge-people")}
              >
                <GitMerge size={18} />
                <span>
                  Review a merge<small>Two accounts may belong to one person</small>
                </span>
              </button>
              <button
                type="button"
                aria-label="Review a split"
                aria-pressed={action === "split-people"}
                onClick={() => choose("split-people")}
              >
                <GitBranch size={18} />
                <span>
                  Review a split<small>Work may belong to a different person</small>
                </span>
              </button>
            </div>
            <div className="identity-pair">
              <Choose label={labels[action][0]} selected={left} exclude={right} pick={pickLeft} />
              <Choose label={labels[action][1]} selected={right} exclude={left} pick={pickRight} />
            </div>
          </>
        )}
        <label className="contact-field">
          Public evidence
          <input
            className="input"
            value={evidence}
            placeholder="Task/id or Provenance/id"
            onChange={(e) => cite(e.target.value)}
            autoComplete="off"
          />
          <small>Enter a public FHIR reference. You’ll review the exact versions before submitting.</small>
        </label>
        <label className="contact-field">
          {prior ? "What does this add?" : "Why investigate?"}
          <textarea
            className="input"
            value={reason}
            rows={3}
            maxLength={1000}
            onChange={(e) => explain(e.target.value)}
            autoComplete="off"
          />
          <small>Describe the evidence. Leave out contact details and private identifiers.</small>
        </label>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy || !ready} className="button primary">
        {busy ? "Checking versions…" : "Check versions"}
      </button>
    </form>
  );
}

function Send({
  label,
  prepare,
  open,
  revoke,
  cancel,
  lock,
}: {
  label: string;
  prepare: () => Command;
  open: Open;
  revoke: () => void;
  cancel?: () => void;
  lock?: (value: boolean) => void;
}) {
  const [pending, retry] = useState<Command>();
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  async function save() {
    if (busy) return;
    wait(true);
    fail("");
    try {
      const command = pending ?? prepare();
      lock?.(true);
      retry(command);
      open(await submit(command));
    } catch (error) {
      if (error instanceof ReviewError && [401, 403].includes(error.status)) return revoke();
      if (error instanceof ReviewError && error.status < 500) {
        retry(undefined);
        lock?.(false);
      }
      fail(problem(error));
    } finally {
      wait(false);
    }
  }
  return (
    <>
      {error && <p role="alert">{error}</p>}
      <div className="identity-actions">
        <button type="button" className="button primary" disabled={busy} onClick={save}>
          {busy ? "Saving…" : pending ? "Retry submission" : label}
        </button>
        {cancel && !busy && !pending && (
          <button type="button" className="button" onClick={cancel}>
            Edit request
          </button>
        )}
      </div>
    </>
  );
}

function Pair({ proposal }: { proposal: Proposal }) {
  const users = useWorkspace((s) => s.users);
  return (
    <div className="identity-pair">
      {[proposal.left, proposal.right].map((ref, i) => {
        const user = users.get(ref.split("/")[1]);
        return (
          <div className="identity-account" key={ref}>
            <small>{labels[proposal.action][i]}</small>
            <strong>{user?.name || ref.split("/")[1]}</strong>
            <small>{ref}</small>
          </div>
        );
      })}
    </div>
  );
}

function CaseId({ id, version }: { id: string; version: string }) {
  const [copyStatus, setCopyStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setCopyStatus("Copied");
    } catch {
      setCopyStatus("Select the ID to copy it.");
    }
  }
  return (
    <>
      <div className="identity-actions">
        <span>
          Case ID <code>{id}</code>
        </span>
        <button className="button small" aria-label="Copy case ID" onClick={copy}>
          <Copy size={14} /> Copy
        </button>
        <span role="status">{copyStatus}</span>
      </div>
      <small>Version {version} · Use this ID to find the case after closure.</small>
    </>
  );
}

function Case({ id, form, open, revoke }: Props & { id: string }) {
  const { data: review, error } = useSnapshot(id, (signal) => readReview(id, signal));
  if (error)
    return (
      <>
        <p role="alert">{error}</p>
        <button className="button" onClick={() => open(id)}>
          Retry opening case
        </button>
      </>
    );
  if (!review) return <p role="status">Opening private case…</p>;
  const proposal = review.submissions.at(-1)!;
  const active = ["requested", "on-hold"].includes(review.status);
  return (
    <>
      <section>
        <div className="identity-actions">
          <h2>{proposal.action === "merge-people" ? "Merge review" : "Split review"}</h2>
          <span className="md-chair">{messages[review.status as keyof typeof messages] || review.status}</span>
        </div>
        <CaseId id={id} version={review.version} />
        <Pair proposal={proposal} />
        <h3>Evidence</h3>
        {review.submissions.map((p) => (
          <p key={p.evidence}>
            {p.reason}
            <small>{p.evidence}</small>
          </p>
        ))}
        {review.notes.map((text, i) => (
          <p key={i}>{text}</p>
        ))}
      </section>
      {active && <Impact review={review} revoke={revoke} />}
      {active && !review.amended && <Actions review={review} form={form} open={open} revoke={revoke} />}
    </>
  );
}

function Impact({ review, revoke }: { review: Review; revoke: () => void }) {
  const { data, error } = usePrivateSnapshot(review.id, (signal) => readImpact(review, signal), revoke);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p role="status">Checking account impact…</p>;
  const [a, b] = data.rows;
  return (
    <section>
      <h2>Account impact</h2>
      <table>
        <thead>
          <tr>
            <th>Current records</th>
            {labels[review.submissions[0].action].map((title) => (
              <th key={title}>{title}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>Account status</th>
            <td>{a.active}</td>
            <td>{b.active}</td>
          </tr>
          <tr>
            <th>Configured sign-in</th>
            <td>{a.configured}</td>
            <td>{b.configured}</td>
          </tr>
          {a.counts.map(({ label, count }, i) => (
            <tr key={label}>
              <th>{label}</th>
              <td>{count ?? "—"}</td>
              <td>{b.counts[i].count ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul>
        {data.warnings.map((text) => (
          <li key={text}>{text}</li>
        ))}
      </ul>
    </section>
  );
}

function Actions({ review, form, open, revoke }: Props & { review: Review }) {
  const [action, set] = useState("");
  const [locked, lock] = useState(false);
  const [reason, input] = useState("");
  return (
    <section>
      <h2>Next step</h2>
      <select
        disabled={locked}
        className="input"
        value={action}
        aria-label="Next step"
        onChange={(e) => {
          set(e.target.value);
          input("");
        }}
      >
        <option value="">Choose an action</option>
        {review.status === "requested" ? (
          <option value="request">Request more evidence</option>
        ) : (
          <option value="supply">Add evidence</option>
        )}
        <option value="rejected">Reject proposal</option>
        <option value="withdrawn">Withdraw proposal</option>
      </select>
      {action === "supply" ? (
        <File lock={lock} form={form} open={open} revoke={revoke} review={review} />
      ) : (
        action && (
          <>
            <label className="contact-field">
              Reason
              <textarea
                className="input"
                disabled={locked}
                rows={2}
                value={reason}
                onChange={(e) => input(e.target.value)}
                maxLength={1000}
                autoComplete="off"
              />
            </label>
            {!!reason.trim() && (
              <Send
                lock={lock}
                key={action + reason}
                label={action === "request" ? "Request evidence" : "Close case"}
                prepare={() =>
                  advance(review, reason, action === "rejected" || action === "withdrawn" ? action : undefined)
                }
                open={open}
                revoke={revoke}
              />
            )}
          </>
        )
      )}
    </section>
  );
}
