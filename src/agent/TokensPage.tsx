// /settings/agent-tokens: your agent tokens (docs/agent-pivots.md, "Tokens"). Lists each token's
// label, scope, dates, last use and how many writes it made (its Device's Provenance count; the
// count opens the list of what it wrote); revoke one or all; create one here as well as from an
// object's agent menu.
import React, { useEffect, useState } from "react";
import { Link } from "../router";
import { canWrite, fetchIssueByKey, requireAccount, toast, useStore } from "../store";
import { Icon, Modal, Spinner, timeAgo } from "../ui";
import { copyText, createToken, listTokens, revokeAllTokens, revokeToken, type MintedToken, type TokenView } from "./client";
import { DEFAULT_LABEL, DEFAULT_LIFETIME_DAYS, scopeSummary } from "./model";
import { fhir } from "../fhir";
import { kindFor, knownKind } from "../kinds";
import { useShowFhir } from "../settings";

const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");

export function TokensPage() {
  const me = useStore((s) => s.me);
  const signedIn = useStore(canWrite) && Boolean(me);
  const [tokens, setTokens] = useState<TokenView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [writesOf, setWritesOf] = useState<string | null>(null);
  const load = () => listTokens().then((t) => { setTokens(t); setError(null); }).catch((e) => setError(e.message));
  useEffect(() => { setTokens(null); if (signedIn) load(); }, [me, signedIn]);

  const revoke = async (t: TokenView) => {
    try { await revokeToken(t.id); toast(`Revoked “${t.label}”; requests with it now get 401`, "success"); load(); }
    catch (e: any) { toast(`Could not revoke: ${e.message}`, "error"); }
  };
  const revokeAll = async () => {
    setConfirmAll(false);
    try { const r = await revokeAllTokens(); toast(`Revoked ${r.revoked} token${r.revoked === 1 ? "" : "s"}`, "success"); load(); }
    catch (e: any) { toast(`Could not revoke: ${e.message}`, "error"); }
  };
  const active = (tokens ?? []).filter((t) => t.state === "active");

  return (
    <div className="page w-list tokens-page">
      <div className="page-head">
        <h1 className="row gap-sm"><Icon name="agent" size={22} /> Agent tokens</h1>
        <p className="muted">A token lets an LLM agent write as you, within its scope. Its writes show as “you via agent (label)”. Make one from the Agent menu on any page, or here. What agents read first: <a href="/llms.txt" target="_blank" rel="noreferrer">/llms.txt</a>.</p>
      </div>
      {!signedIn ? (
        <div className="empty-state small"><p>Choose an account to see and manage its agent tokens.</p><button className="btn btn-primary" onClick={() => requireAccount()}><Icon name="user" /> Choose account</button></div>
      ) : <>
        <div className="toolbar">
          <button className="btn btn-primary" onClick={() => setCreating(true)}><Icon name="plus" /> Create token</button>
          <button className="btn" onClick={() => setConfirmAll(true)} disabled={!active.length}>Revoke all</button>
          <span className="muted small">{tokens ? `${active.length} active of ${tokens.length}` : ""}</span>
        </div>
        {error ? <p className="ff-notice error" role="alert">{error}</p> : !tokens ? <Spinner /> : !tokens.length ? <p className="muted">No tokens yet.</p> : (
          <ul className="token-list">
            {tokens.map((t) => (
              <li key={t.id} className={`token-row token-${t.state}`}>
                <div className="token-main">
                  <div className="row gap-sm wrap"><b>{t.label}</b> <span className={`lozenge ${t.state === "active" ? "lozenge-done" : "lozenge-cancelled"}`}>{t.state}</span></div>
                  <div className="small"><code className="token-scope">{t.scope}</code> <span className="muted">{scopeSummary(t.scope)}</span></div>
                  <dl className="token-facts small">
                    <div><dt>Created</dt><dd>{day(t.created)}</dd></div>
                    <div><dt>{t.state === "revoked" ? "Revoked" : "Expires"}</dt><dd>{t.state === "revoked" ? day(t.revoked) : day(t.expires)}</dd></div>
                    <div><dt>Last used</dt><dd>{t.lastUsed ? timeAgo(t.lastUsed) : "never"}</dd></div>
                    <div><dt>Writes</dt><dd>{t.writes ? <button className="link-btn" aria-expanded={writesOf === t.id} onClick={() => setWritesOf(writesOf === t.id ? null : t.id)}>{t.writes}</button> : 0}</dd></div>
                  </dl>
                  {writesOf === t.id && <TokenWrites device={t.device} />}
                </div>
                {t.state === "active" && <button className="btn btn-sm" onClick={() => revoke(t)} aria-label={`Revoke ${t.label}`}>Revoke</button>}
              </li>
            ))}
          </ul>
        )}
      </>}
      {creating && <CreateToken onClose={() => setCreating(false)} onCreated={load} />}
      {confirmAll && (
        <Modal onClose={() => setConfirmAll(false)} label="Revoke all tokens" width={460}>
          <div className="modal-head"><h2>Revoke all {active.length} active tokens?</h2></div>
          <div className="modal-body"><p>Every agent using one of them gets 401 from its next request. This can't be undone; make new tokens if you need them.</p></div>
          <div className="modal-foot"><div className="grow" /><button className="btn" onClick={() => setConfirmAll(false)}>Cancel</button><button className="btn btn-danger" onClick={revokeAll} autoFocus>Revoke all</button></div>
        </Modal>
      )}
    </div>
  );
}

const WRITES_SHOWN = 20;
const verb: Record<string, string> = { CREATE: "Created", UPDATE: "Changed", DELETE: "Deleted" };

/** A token's latest writes (its Device's Provenance), each linked to the object it wrote (a comment: the object it is on). */
function TokenWrites({ device }: { device?: string }) {
  const fhirOn = useShowFhir();
  const [rows, setRows] = useState<{ id: string; at: string; what: string; title: string; href?: string }[] | null>(null);
  useEffect(() => {
    if (!device) { setRows([]); return; }
    const cache = new Map<string, Promise<any>>();
    const read = (ref: string) => { if (!cache.has(ref)) cache.set(ref, fhir("GET", ref).catch(() => null)); return cache.get(ref)!; };
    // "Issue IGP-12: Title" and its page; objects without a page of their own open on the FHIR page (FHIR details only).
    const describe = (r: any): { title: string; href?: string } => {
      const known = knownKind(r), kind = kindFor(r), x = kind.parse(r);
      const name = `${known ? kind.name : kind.resourceType} ${kind.key(x)}${kind.title(x) !== kind.key(x) ? `: ${kind.title(x)}` : ""}`;
      return { title: name, href: known || fhirOn ? kind.href(x) : undefined };
    };
    (async () => {
      const b = await fhir("GET", `Provenance?agent=Device/${device}&_sort=-recorded&_count=${WRITES_SHOWN}`);
      const provs: any[] = (b.entry || []).map((e: any) => e.resource);
      setRows(await Promise.all(provs.map(async (p) => {
        // Each target is a version ("Task/x/_history/3"); the current resource gives the title and page.
        const ref = String(p.target?.[0]?.reference ?? "").split("/_history")[0];
        const what = verb[p.activity?.coding?.[0]?.code] ?? "Wrote";
        const r = ref ? await read(ref) : null;
        if (!r) return { id: p.id, at: p.recorded, what, title: fhirOn && ref ? ref : "something that no longer exists" };
        const on = r.resourceType === "Communication" && r.partOf?.[0]?.reference ? await read(r.partOf[0].reference) : null;
        if (on) return { id: p.id, at: p.recorded, what: `${what} a comment on`, ...describe(on) };
        return { id: p.id, at: p.recorded, what, ...describe(r) };
      })));
    })().catch(() => setRows([]));
  }, [device, fhirOn]);
  if (!rows) return <Spinner />;
  return (
    <ul className="token-writes small">
      {rows.map((w) => <li key={w.id}><span className="muted">{timeAgo(w.at)}</span> {w.what} {w.href ? <Link to={w.href}>{w.title}</Link> : w.title}</li>)}
      {!rows.length && <li className="muted">No writes found.</li>}
    </ul>
  );
}

function CreateToken({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const spaces = useStore((s) => s.spaces);
  const [label, setLabel] = useState(() => localStorage.getItem("stoke.agentLabel") || DEFAULT_LABEL);
  const [kind, setKind] = useState<"draft" | "space" | "issue" | "form" | "account">("space");
  const [space, setSpace] = useState(spaces[0]?.id ?? "");
  const [value, setValue] = useState("");
  const [days, setDays] = useState(DEFAULT_LIFETIME_DAYS);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<MintedToken | null>(null);
  const create = async () => {
    setBusy(true);
    try {
      let scope = "account";
      if (kind === "draft") scope = "draft:"+value.trim().replace(/^.*\/pages\//,"").split(/[?#]/)[0];
      if (kind === "space") scope = `space:${space}`;
      if (kind === "form") scope = `form:${value.trim()}`;
      if (kind === "issue") {
        const i = await fetchIssueByKey(value.trim().toUpperCase());
        if (!i) throw new Error(`No issue ${value.trim()}`);
        scope = `issue:${i.id}`;
      }
      const t = await createToken({ label: label.trim() || DEFAULT_LABEL, scope, expiresInDays: days });
      setMade(t);
      onCreated();
    } catch (e: any) { toast(`Could not create the token: ${e.message}`, "error"); }
    setBusy(false);
  };
  return (
    <Modal onClose={onClose} label="Create an agent token" width={560}>
      <div className="modal-head"><h2>{made ? "Token created" : "Create an agent token"}</h2><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
      <div className="modal-body">
        {made ? <>
          <p>Copy it now: it is shown only once (Stoke keeps a keyed hash, not the token).</p>
          <div className="token-secret"><code>{made.token}</code></div>
          <p className="small muted">Send it as <code>Authorization: Bearer …</code>. Scope <code>{made.scope}</code>, valid until {day(made.expires)}.</p>
        </> : (
          <div className="form-grid agent-create">
            <label htmlFor="t-label">Label</label><input id="t-label" className="input" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
            <label htmlFor="t-kind">Scope</label>
            <select id="t-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value as any)}>
              <option value="space">One space</option><option value="draft">One page draft</option><option value="issue">One issue</option><option value="form">One form</option><option value="account">My whole account</option>
            </select>
            {kind === "space" && <><label htmlFor="t-space">Space</label><select id="t-space" className="select" value={space} onChange={(e) => setSpace(e.target.value)}>{spaces.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.key})</option>)}</select></>}
            {kind === "draft" && <><label htmlFor="t-page">Page ID or URL</label><input id="t-page" className="input" value={value} onChange={e=>setValue(e.target.value)}/></>}
            {kind === "issue" && <><label htmlFor="t-issue">Issue key</label><input id="t-issue" className="input" value={value} placeholder="KEY-n" onChange={(e) => setValue(e.target.value)} /></>}
            {kind === "form" && <><label htmlFor="t-form">Form url</label><input id="t-form" className="input" value={value} placeholder="Questionnaire.url" onChange={(e) => setValue(e.target.value)} /></>}
            <span /><span className="muted small">{kind === "draft" ? "edit one shared draft without publishing" : kind === "account" ? scopeSummary("account") : kind === "space" ? scopeSummary(`space:${space}`) : kind === "issue" ? "update the issue and comment on it" : "create and amend your own responses to the form"}</span>
            <label htmlFor="t-days">Lifetime</label>
            <select id="t-days" className="select" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[1, 7, 30, 90, 365].map((d) => <option key={d} value={d}>{d === 365 ? "1 year" : d === 1 ? "1 day" : `${d} days`}</option>)}</select>
          </div>
        )}
      </div>
      <div className="modal-foot"><div className="grow" />
        {made ? <><button className="btn" onClick={() => copyText(made.token).then(() => toast("Token copied", "success"))}><Icon name="copy" /> Copy token</button><button className="btn btn-primary" onClick={onClose}>Done</button></>
          : <><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={create} disabled={busy || ((kind === "draft" || kind === "issue" || kind === "form") && !value.trim())}>{busy ? "Creating…" : "Create token"}</button></>}
      </div>
    </Modal>
  );
}
