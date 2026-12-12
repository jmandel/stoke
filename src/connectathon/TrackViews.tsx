// A track space's pages: Overview (the track page as one readable page, with sign-up) and
// Participants (who signed up).
// docs/connectathon-design.md, "Features and FHIR model".
import React, { useEffect, useState } from "react";
import type { Space } from "../model";
import { Link } from "../router";
import { attempt, getState, loadSpace, requireAccount, spaceData, toast, useStore } from "../store";
import { SpaceIssuesLink } from "../views/IssueList";
import { Avatar, Icon, Markdown, Modal, Spinner, UserName } from "../ui";
import { FormFill } from "../forms/Fill";
import { deleteResponse } from "../forms/api";
import type { QuestionnaireResponse } from "../forms/model";
import { useTrack, type TrackBundle } from "./data";
import { groupPeople, participantCount, type PersonEntry } from "./model";
import { trackPageView } from "./pages";
import { ExtLink, InlineLinks, TrackHead, fmtDay, trackUrl } from "./ui";
import { sectionOf, stripHints, type Section } from "../wiki/model";
import { PageBody, PropertyRows, pagePropsOf } from "../blocks/PageBody";
import { editHref, pageHref } from "../wiki/api";
import { spaceHome } from "../views/common";

/** Loading and error states shared by the track pages. */
export function WithTrack({ space, children }: { space: Space; children: (t: TrackBundle, reload: () => void) => React.ReactNode }) {
  const { data, error, reload } = useTrack(space);
  useEffect(() => { loadSpace(space.key); }, [space.key]);
  if (error && !data) return <div className="empty-state"><h2>Could not load {space.name}</h2><p className="muted">{error}</p><button className="btn" onClick={reload}>Try again</button></div>;
  if (!data) return <div className="center-fill"><Spinner /></div>;
  return <>{children(data, reload)}</>;
}

type Roster = Pick<TrackBundle, "participants"|"participationQrs"|"forms"|"page"|"event"> & {group?:any};
/** Page-based tracks use the same roster as legacy Group sign-ups. */
export function SignUpDialog({ t, onClose, onDone, response }: { t: Roster; onClose: () => void; onDone: () => void; response?: QuestionnaireResponse }) {
  const me = useStore((s) => s.me);
  const q = t.forms.participation;
  return (
    <Modal onClose={onClose} label={`Sign up for ${t.group?.name ?? t.page?.title}`} width={760}>
      <div className="modal-head"><h2>{response ? "Edit sign-up" : `Sign up for ${t.group?.name ?? t.page?.title}`}</h2><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
      <div className="modal-body">
        <p className="muted small">One response per system. Everyone in the space can see it, so leave credentials out.</p>
        {!q ? <p className="ff-notice error">This track has no participation form yet.</p> : (
          <FormFill questionnaire={q} response={response} author={me} subject={t.group ? `Group/${t.group.id}` : `Composition/${t.page!.id}`} hideHeader allowDraft={false}
            onSaved={(qr) => { if (qr.status !== "in-progress") { toast(response ? "Sign-up updated" : "Signed up", "success"); onDone(); } }} onCancel={onClose} />
        )}
      </div>
    </Modal>
  );
}

export function TrackOverview({ space }: { space: Space }) {
  return <WithTrack space={space}>{(t, reload) => <Overview space={space} t={t} reload={reload} />}</WithTrack>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A summary that only repeats the title ("Oral Health Interoperability Alliance-") says nothing. */
const sameText = (a: string, b: string) => { const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ""); return n(a) === n(b); };

/** A role or similar description, shown in full. */
function Brief({ text, space }: { text?: string; space: string }) {
  return text?.trim() ? <Markdown text={text.trim()} space={space} /> : null;
}

/** A scenario: its name, then everything about it (description, roles, steps). */
function ScenarioItem({ s, space }: { s: Section; space: string }) {
  const body = stripHints(s.markdown);
  return (
    <li>
      <div className="cat-item-name">{s.title || "Unnamed scenario"}</div>
      {body && <Markdown text={body} space={space} />}
    </li>
  );
}

const names = (ids: string[]) => {
  const users = getState().users;
  const ns = ids.map((id) => users.get(id)?.name ?? id);
  return ns.length <= 1 ? ns.join("") : `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`;
};

function Overview({ space, t, reload: _reload }: { space: Space; t: TrackBundle; reload: () => void }) {
  const issues = useStore((s) => spaceData(s, space.id)?.issues);
  const [signup, setSignup] = useState(false);
  const page = t.page;
  const v = page ? trackPageView(page) : undefined;
  const openDecisions = [...(issues?.values() ?? [])].filter((i) => i.type === "decision" && !i.done).length;
  const signedUp = participantCount(t.participants);
  const signUp = async () => { if (await requireAccount()) setSignup(true); };
  const leads = t.leads;
  const links = v?.links ?? [];
  const props = page ? pagePropsOf(page.raw, sectionOf(page, "properties")?.markdown).filter((x) => x.text) : [];
  const emails = leads.filter((l) => l.email).map((l) => l.email);
  return (
    <div className="page w-list cat-page-simple">
      <TrackHead space={space} event={t.event} current="overview" t={t} title={space.name}>
        {v?.summary && !sameText(v.summary, space.name) && <p className="cat-lede"><InlineLinks text={v.summary.replace(/\s*\n\s*/g, " ")} /></p>}
        {(props.length > 0 || links.length > 0 || emails.length > 0) && (
          <dl className="cat-facts">
            <PropertyRows values={props} space={space.key} />
            {(links.length > 0 || emails.length > 0) && <>
              <dt>Links</dt>
              <dd>{links.map((x, i) => <React.Fragment key={i}>{i > 0 && <span className="cat-sep" aria-hidden> · </span>}<InlineLinks text={x} /></React.Fragment>)}
                {emails.length > 0 && <>{links.length > 0 && <span className="cat-sep" aria-hidden> · </span>}<a href={`mailto:${emails.join(",")}`}>Email {emails.length === 1 ? "the lead" : "the leads"}</a></>}
              </dd>
            </>}
          </dl>
        )}
        {t.draft && <p className="cat-meta cat-draft-note">Unpublished changes by {names(t.draft.authors)} · <Link to={editHref(page!, spaceHome(space.key))}>Open the draft</Link></p>}
      </TrackHead>

      <div className="cat-prose">
        <div className="cat-signup">
          <button className="btn btn-primary" onClick={signUp}>Sign up</button>
          <Link to={trackUrl(space.key, "participants")}>{signedUp ? `${plural(signedUp, "participant")} signed up` : "No one has signed up yet"}</Link>
          {openDecisions > 0 && <><span className="cat-sep" aria-hidden>·</span><Link to={`/issues?q=${encodeURIComponent(`space = ${space.key} AND type = Decision AND done = false ORDER BY rank`)}`}>{plural(openDecisions, "open decision")}</Link></>}
        </div>

        {!page && <p className="muted">This track has no track page yet.</p>}
        {v?.description && <PageBody markdown={v.description} page={page} space={space.key} className="cat-body" />}

        {v && v.roles.length > 0 && <>
          <h2 className="cat-h2">Roles</h2>
          <ul className="cat-items">{v.roles.map((r, i) => <li key={i}><div className="cat-item-name">{r.title}</div><Brief text={stripHints(r.markdown)} space={space.key} /></li>)}</ul>
        </>}

        {v && v.scenarios.length > 0 && <>
          <h2 className="cat-h2">Scenarios</h2>
          <ul className="cat-items">{v.scenarios.map((s, i) => <ScenarioItem key={i} s={s} space={space.key} />)}</ul>
        </>}

        {v?.others.map((s, i) => <React.Fragment key={i}><h2 className="cat-h2">{s.title}</h2><PageBody markdown={s.markdown} page={page} space={space.key} className="cat-body" /></React.Fragment>)}

        <p className="cat-footnote"><SpaceIssuesLink space={space} /></p>


        {page && (
          <p className="cat-footnote">
            {t.source && <>{t.source.url ? <ExtLink href={t.source.url}>Imported from Confluence</ExtLink> : "Imported from Confluence"}{t.source.imported ? ` on ${fmtDay(t.source.imported)}` : ""}. </>}
            <Link to={`${pageHref(page)}?activity=history`}>Page history</Link>
          </p>
        )}
      </div>
      {signup && <SignUpDialog t={t} onClose={() => setSignup(false)} onDone={() => { setSignup(false); _reload(); }} />}
    </div>
  );
}

// ---------- participants ----------
export function TrackParticipants({ space }: { space: Space }) {
  return <WithTrack space={space}>{(t, reload) => <Participants space={space} t={t} reload={reload} />}</WithTrack>;
}

/**
 * Who is coming and what they bring, for finding test partners: one row per person (their systems
 * and the roles each plays underneath), people from the same organization grouped under it, and
 * a "Testing as" filter ("who brings an Imaging FHIR Server?").
 */
export function Participants({ space, t, reload }: { space?: Space; t: Roster; reload: () => void }) {
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.users);
  const [dialog, setDialog] = useState<{ response?: QuestionnaireResponse } | null>(null);
  const [role, setRole] = useState<string>("");
  const list = t.participants;
  const withdraw = async (id: string) => {
    if (!confirm("Withdraw this sign-up?")) return;
    const qr = t.participationQrs.find((x) => x.id === id);
    if (qr && (await attempt("Could not withdraw the sign-up", () => deleteResponse(qr).then(() => true)))) { toast("Sign-up withdrawn", "success"); reload(); }
  };
  const signUp = async () => { if (await requireAccount()) setDialog({}); };

  const roleCounts = new Map<string, number>();
  // How many people (not systems) bring each role.
  const roleAuthors = new Map<string, Set<string>>();
  for (const p of list) for (const r of p.roles) roleAuthors.set(r.label, (roleAuthors.get(r.label) ?? new Set()).add(p.author ?? p.id));
  for (const [r, who] of roleAuthors) roleCounts.set(r, who.size);
  const shown = role ? list.filter((p) => p.roles.some((r) => r.label === role)) : list;
  const people = groupPeople(shown, (id) => users.get(id ?? "")?.name ?? "");
  const nPeople = participantCount(list);

  const person = (x: PersonEntry, showOrg: boolean) => (
    <li key={x.key} className="cat-person">
      <Avatar id={x.author} size={32} />
      <div className="min0">
        <div className="cat-person-name"><UserName id={x.author} link />{showOrg && x.org ? <span className="cat-org"> · {x.org}</span> : null}
          {x.systems.every((p) => p.example) && <span className="lozenge lozenge-new cat-example" title="Example data, not a real sign-up">Example</span>}</div>
        {x.systems.map((p) => (
          <div key={p.id} className="cat-system">
            <Link to={`/responses/${p.id}`} title="Open the sign-up">{p.system}{p.version ? ` ${p.version}` : ""}</Link>
            {p.roles.length > 0 && <span className="muted"> — {p.roles.map((r) => r.label).join(", ")}</span>}
            {p.author === me && <> <span aria-hidden>·</span> <button className="link-btn" onClick={() => setDialog({ response: t.participationQrs.find((q) => q.id === p.id) })}>Edit</button> <span aria-hidden>·</span> <button className="link-btn" onClick={() => withdraw(p.id)}>Withdraw</button></>}
          </div>
        ))}
      </div>
    </li>
  );

  return (
    <div className="page w-list cat-page-simple">
      {space && <TrackHead space={space} event={t.event} current="participants" t={t as TrackBundle} title={space.name} />}
      <div className="cat-prose">
        <div className="cat-signup">
          <button className="btn btn-primary" onClick={signUp}>Sign up</button>
          <span>{list.length ? `${plural(nPeople, "participant")} signed up` : "No one has signed up yet"}</span>
          {roleCounts.size > 1 && (
            <label className="cat-role-filter">Testing as
              <select className="select" value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="">Any role ({nPeople})</option>
                {[...roleCounts].sort((x, y) => x[0].localeCompare(y[0])).map(([r, n]) => <option key={r} value={r}>{r} ({n})</option>)}
              </select>
            </label>
          )}
        </div>
        {role && !people.length && <p className="muted">Nobody is testing as {role}.</p>}
        {people.length > 0 && (
          <ul className="cat-people">
            {people.map((g) => g.kind === "org"
              ? <li key={g.org} className="cat-org-group"><div className="cat-org-h">{g.org} <span className="muted">· {plural(g.people.length, "person", "people")}</span></div><ul className="cat-people">{g.people.map((x) => person(x, false))}</ul></li>
              : person(g.person, true))}
          </ul>
        )}
      </div>
      {dialog && <SignUpDialog t={t} response={dialog.response} onClose={() => setDialog(null)} onDone={() => { setDialog(null); reload(); }} />}
    </div>
  );
}

