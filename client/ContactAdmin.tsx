import React, { useState } from "react";
import { Building2, CheckCircle2, ChevronRight, LockKeyhole, Search } from "lucide-react";
import { isWorkEmail } from "../src/community/account";
import type { User } from "../src/model";
import { Avatar } from "./Avatar";
import { useContactAccess } from "./useContactAccess";
import { useSnapshot } from "./useData";
import { useWorkspace } from "./workspace";
import { ContactError, correctContact, workContacts, type Correction, type CurrentEmployment, type Employment } from "./workContact";

export default function ContactAdmin() {
  const allowed = useContactAccess();
  return (
    <article className="landing narrow contact-admin">
      <div className="heading">
        <div>
          <div className="eyebrow"><LockKeyhole size={13} /> Identity stewardship</div>
          <h1>Private work contacts</h1>
        </div>
      </div>
      {allowed === undefined ? <p role="status">Checking access…</p> : allowed ? <Accounts /> : (
        <p role="alert">Only identity stewards can access this page.</p>
      )}
    </article>
  );
}

function Accounts() {
  const people = useWorkspace(s => s.users);
  const [query, search] = useState("");
  const [target, select] = useState<User>();
  const [revision, reload] = useState(0);
  const q = query.trim().toLowerCase().replace(/^practitioner\//, "");
  const matches = !target && q ? [...people.values()].filter(user =>
    user.id.toLowerCase().includes(q) || user.name.toLowerCase().includes(q)
  ).sort((a, b) => Number(b.id.toLowerCase() === q) - Number(a.id.toLowerCase() === q)) : [];
  return (
    <>
      {target ? (
        <>
          <div className="contact-person flex">
            <Avatar user={target} size={36} />
            <div>
              <h2>{target.name}</h2>
              <small>Practitioner/{target.id}</small>
            </div>
            <button className="button push" onClick={() => select(undefined)}>Change person</button>
          </div>
          <Employments key={target.id + ":" + revision} id={target.id} reload={() => reload(n => n + 1)} />
        </>
      ) : (
        <>
          <label className="contact-field">Find a person by name or account ID
            <span className="find-field">
              <Search size={16} />
              <input autoComplete="off" spellCheck={false} value={query} onChange={e => search(e.target.value)} />
            </span>
          </label>
          {q && !matches.length && <p role="status">No matching people.</p>}
          {matches.length > 10 && <p role="status">Showing 10 of {matches.length} people. Type more to narrow the list.</p>}
          {matches.slice(0, 10).map(user => (
            <div className="paper-row" key={user.id}>
              <span><strong>{user.name}</strong><small>Practitioner/{user.id}</small></span>
              <button className="button" aria-label={"View employments for " + user.name + " (" + user.id + ")"}
                onClick={() => select(user)}>View employments</button>
            </div>
          ))}
        </>
      )}
      <p className="contact-scope">Only the selected employment’s private work email changes. Sign-in, permissions,
        notifications, public Practitioner details and the frozen HL7 directory stay the same.</p>
    </>
  );
}

const day = (value: string) => new Date(value + "T00:00:00Z").toLocaleDateString("en", {
  month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
});

function Job({ job }: { job: Employment }) {
  return (
    <span className="contact-job">
      <Building2 size={18} />
      <span>
        <strong>{job.employer}</strong>
        <span>{job.status} · {job.end ? day(job.start) + " – " + day(job.end)
          : (job.status === "Current" ? "Since " : "Start date ") + day(job.start)}</span>
        <small>{job.organization} · PractitionerRole/{job.id}</small>
      </span>
    </span>
  );
}

function Employments({ id, reload }: { id: string; reload: () => void }) {
  const { data, error } = useSnapshot(id, signal => workContacts(id, signal));
  const [job, choose] = useState<CurrentEmployment>();
  const [failure, fail] = useState("");
  if (error || failure) return <>
    <p role="alert">{failure || "Private work contacts are unavailable."}</p>
    <button className="button" onClick={reload}>Reload employments</button>
  </>;
  if (!data) return <p role="status">Loading work contacts…</p>;
  if (!data.length) return <p role="status">No employment records are available for this person.</p>;
  if (job) return <Edit job={job} reload={reload} fail={fail} />;
  const current = data.filter(item => item.status === "Current");
  const other = data.filter(item => item.status !== "Current");
  return (
    <>
      <section aria-labelledby="choose-employment">
        <h2 id="choose-employment">Current roles</h2>
        {current.length
          ? <p>Choose the employer and dates that match the address you need to correct.</p>
          : <p>No current work contacts are available.</p>}
        {current.map(item => (
          <button key={item.id} className="contact-choice" onClick={() => choose(item)}>
            <Job job={item} /><ChevronRight size={18} />
          </button>
        ))}
      </section>
      {!!other.length && (
        <section className="contact-history" aria-labelledby="other-employment">
          <h2 id="other-employment">Other employment records</h2>
          <p>These records are read-only. Work emails are hidden.</p>
          {other.map(item => <Job key={item.id} job={item} />)}
        </section>
      )}
    </>
  );
}

function Edit({ job, reload, fail }: { job: CurrentEmployment; reload: () => void; fail: (message: string) => void }) {
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState("");
  const [busy, saving] = useState(false);
  const [retry, setRetry] = useState<Correction>();
  const [done, saved] = useState(false);
  const valid = isWorkEmail(email) && email !== job.email && reason.trim().length > 0;
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid || busy) return;
    const change = retry ?? { email, reason: reason.trim(), key: crypto.randomUUID() };
    saving(true);
    try {
      await correctContact(job, change);
      saved(true);
    } catch (err) {
      if (!(err instanceof ContactError) || err.status >= 500) setRetry(change);
      else if ([409, 412, 428].includes(err.status))
        fail("This version can no longer be saved. Reload and review the current employment before editing.");
      else if (err.status === 422) fail("Check the work email and reason, then reload the employments.");
      else fail("Private work contacts are unavailable.");
    } finally {
      saving(false);
    }
  }
  return (
    <>
      <div className="contact-assignment flex">
        <Job job={job} />
        <button className="button small push" disabled={busy} onClick={reload}>
          {retry ? "Reload employments" : done ? "View employments" : "Change employment"}
        </button>
      </div>
      {done ? <p role="status" className="flex"><CheckCircle2 size={18} />Work email correction saved.</p> : (
        <form onSubmit={submit} autoComplete="off">
          <div>Current work email<br /><strong>{job.email}</strong></div>
          <label className="contact-field">New work email
            <input className="input" type="email" spellCheck={false} required maxLength={254}
              disabled={busy || !!retry} value={email} onChange={e => setEmail(e.target.value)} />
          </label>
          {email && !isWorkEmail(email) && <span role="status">Enter one valid work email.</span>}
          {email && email === job.email && <span role="status">Enter a different work email.</span>}
          <label className="contact-field">Reason for correction
            <textarea className="input" required maxLength={500} rows={2} aria-describedby="reason-hint"
              spellCheck={false} disabled={busy || !!retry} value={reason} onChange={e => setReason(e.target.value)} />
            <small id="reason-hint">The reason goes in the audit history. Omit contact details.</small>
          </label>
          {retry && <span role="alert">Couldn’t confirm the save. Retry the same correction or reload to check the current record.</span>}
          <button className="button primary" disabled={busy || !valid}>
            {busy ? "Saving…" : retry ? "Retry correction" : "Save correction"}
          </button>
        </form>
      )}
    </>
  );
}
