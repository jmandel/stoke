// The Agent ▾ menu in every object's header (docs/agent-pivots.md):
//   Copy agent onboarding prompt  one click: a new token of the narrowest scope for this page
//                                 (1 year, label "Agent (<page title>)") inside a complete prompt
//   Customize…                    the preview: scope, lifetime, label, editable text
//   Copy token only · Copy curl · Open llms.txt
// Usage: <AgentMenu target={formTarget({ form })} /> (targets in ./targets).
import React, { useEffect, useMemo, useState } from "react";
import { Link, navigate } from "../router";
import { canWrite, requireAccount, toast, useStore } from "../store";
import { Icon, Modal } from "../ui";
import { MenuButton } from "../views/kit/Menu";
import { useShowFhir } from "../settings";
import { copyText, createToken, type MintedToken } from "./client";
import { sectionUrl } from "./llms-sections";
import { DEFAULT_LIFETIME_DAYS, TOKEN_PLACEHOLDER, scopeSummary } from "./model";
import type { PromptContext } from "./prompts";
import type { AgentTarget } from "./targets";

export type { AgentTarget } from "./targets";
export * from "./targets";

const NO_TOKEN = "none";
const LIFETIMES = [1, 7, 30, 90, DEFAULT_LIFETIME_DAYS];
const lifetimeName = (d: number) => (d === 365 ? "1 year" : d === 1 ? "1 day" : `${d} days`);
const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
/** "Agent (<page title>)", within the server's 60 characters. */
export const agentLabel = (title: string) => `Agent (${title.length > 51 ? `${title.slice(0, 50)}…` : title})`;

/** "Demo User via agent (Claude)", with the agent mark: shown wherever a write made with a token is listed. */
export function ViaAgent({ via }: { via?: { label: string; device?: string } }) {
  const fhir = useShowFhir();
  if (!via) return null;
  return <span className="via-agent" title={fhir && via.device ? `Written with an agent token (Device/${via.device})` : "Written with an agent token"}> <Icon name="agent" size={12} /> via agent ({via.label})</span>;
}

function useOwner() {
  const me = useStore((s) => s.me);
  const name = useStore((s) => s.users.get(s.me)?.name ?? s.me);
  const can = useStore(canWrite);
  return { me, name, signedIn: Boolean(me) && can };
}

function context(owner: string, scope: string, label: string, days: number, token?: string, subscribe?: PromptContext["subscribe"], presence?: boolean): PromptContext {
  const origin = location.origin;
  const base: PromptContext = scope === NO_TOKEN ? { origin } : { origin, token: token ?? TOKEN_PLACEHOLDER, scope, ownerName: owner, label, expires: new Date(Date.now() + days * 864e5).toISOString() };
  return { ...base, ...(subscribe ? { subscribe } : {}), ...(presence ? { presence } : {}) };
}

const mint = (scope: string, label: string, days: number): Promise<MintedToken> => createToken({ label, scope, expiresInDays: days });
const manage = { label: "Agent tokens", run: () => navigate("/settings/agent-tokens") };

export function AgentMenu({ target }: { target: AgentTarget }) {
  const [preview, setPreview] = useState(false);
  const owner = useOwner();
  const narrowest = target.scopes[0];
  const label = agentLabel(target.title);
  const subscribe = target.subscribe ? "sse" as const : undefined;

  const copyOnboarding = async () => {
    // Without an account (or a page with no scope of its own) the prompt goes without a token.
    if (!owner.signedIn || !narrowest) {
      try {
        await copyText(target.prompt(context(owner.name, NO_TOKEN, "", 0, undefined, subscribe)));
        if (!owner.signedIn) toast("Copied onboarding prompt without a token · choose an account for write access", "success", { label: "Choose account", run: () => { requireAccount(); } });
        else toast("Copied onboarding prompt without a token (this page has no narrower scope; use Customize… for one)", "success");
      } catch (e: any) { toast(`Could not copy: ${e.message}`, "error"); }
      return;
    }
    const tok = mint(narrowest.value, label, DEFAULT_LIFETIME_DAYS);
    try {
      await copyText(tok.then((t) => target.prompt(context(owner.name, narrowest.value, label, DEFAULT_LIFETIME_DAYS, t.token, subscribe))));
      await tok;
      toast(`Copied onboarding prompt with a token for ${narrowest.name} (valid 1 year)`, "success", manage);
    } catch (e: any) { toast(`Could not copy the prompt: ${e.message}`, "error"); }
  };
  const copyToken = async () => {
    if (!owner.signedIn && !(await requireAccount())) return;
    if (!narrowest) { setPreview(true); return; } // only "account" fits: that needs the explicit choice in Customize
    const tok = mint(narrowest.value, label, DEFAULT_LIFETIME_DAYS);
    try {
      await copyText(tok.then((t) => t.token));
      const t = await tok;
      toast(`Copied a new token for ${narrowest.name}, valid until ${shortDate(t.expires)}. It is shown only once.`, "success", manage);
    } catch (e: any) { toast(`Could not create the token: ${e.message}`, "error"); }
  };
  const copyCurl = async () => {
    try { await copyText(target.curl(location.origin)); toast("Copied the curl command (set STOKE_TOKEN for writes)", "success"); }
    catch (e: any) { toast(`Could not copy: ${e.message}`, "error"); }
  };
  const hint = !owner.signedIn ? "Without a token: choose an account for write access"
    : narrowest ? `With a new token for ${narrowest.name}, valid 1 year` : "Without a token: this page has no narrower scope";
  return (
    <>
      <MenuButton label="Agent" className="btn btn-sm mark-btn agent-btn" width={300} items={[
        { label: "Copy agent onboarding prompt", hint, run: copyOnboarding },
        { label: "Customize…", hint: "Scope, lifetime, label and text", run: () => setPreview(true) },
        { label: "Copy token only", run: copyToken },
        { label: "Copy curl", run: copyCurl },
        { label: "Open llms.txt", href: "/llms.txt" },
      ]}><Icon name="agent" size={14} /> Agent <Icon name="chevron" size={12} /></MenuButton>
      {preview && <AgentPreview target={target} onClose={() => setPreview(false)} />}
    </>
  );
}

/** Customize…: label, scope (narrowest first), lifetime and the editable prompt, then Copy. */
export function AgentPreview({ target, onClose }: { target: AgentTarget; onClose: () => void }) {
  const owner = useOwner();
  const defaultLabel = agentLabel(target.title);
  const [label, setLabel] = useState(defaultLabel);
  const [scope, setScope] = useState(() => (owner.signedIn ? target.scopes[0]?.value ?? NO_TOKEN : NO_TOKEN));
  const [days, setDays] = useState(DEFAULT_LIFETIME_DAYS);
  const [subscribe, setSubscribe] = useState<"" | "sse" | "rest-hook">(target.subscribe ? "sse" : "");
  const [presence, setPresence] = useState(false);
  useEffect(() => { if (scope === NO_TOKEN && subscribe === "rest-hook") setSubscribe("sse"); }, [scope]);
  const [task,setTask] = useState("");
  const built = useMemo(() => target.prompt({task, ...context(owner.name, scope, label.trim() || defaultLabel, days, undefined, subscribe || undefined, presence)}), [task,target, owner.name, scope, label, days, subscribe, presence]);
  const [text, setText] = useState(built);
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<MintedToken | "plain" | null>(null);
  useEffect(() => { if (!edited) setText(built); }, [built]);
  useEffect(() => { if (owner.signedIn && scope === NO_TOKEN && target.scopes[0]) setScope(target.scopes[0].value); }, [owner.signedIn]);

  const options = [
    ...target.scopes.map((s) => ({ value: s.value, name: s.name[0].toUpperCase() + s.name.slice(1), hint: scopeSummary(s.value) })),
    { value: "account", name: "My whole account", hint: `${scopeSummary("account")}: only if the agent needs it` },
    { value: NO_TOKEN, name: "No token", hint: "The agent can read everything but write nothing" },
  ];
  const copy = async () => {
    setBusy(true);
    const l = label.trim() || defaultLabel;
    try {
      if (scope === NO_TOKEN) { await copyText(text); setDone("plain"); }
      else {
        const tok = mint(scope, l, days);
        await copyText(tok.then((t) => text.split(TOKEN_PLACEHOLDER).join(t.token)));
        setDone(await tok);
      }
    } catch (e: any) { toast(`Could not copy: ${e.message}`, "error"); }
    setBusy(false);
  };
  return (
    <Modal onClose={onClose} label="Customize the agent onboarding prompt" width={860} className="agent-preview">
      <div className="modal-head"><h2>Onboarding prompt for the {target.what}</h2><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
      <div className="modal-body">
        {done ? (
          <div className="agent-done" role="status">
            {done === "plain" ? <p><b>Copied.</b> The prompt has no token: the agent can read, and will ask you for a token before writing.</p> : <>
              <p><b>Copied</b> the prompt with a new token, “{done.label}”.</p>
              <ul className="small">
                <li>Scope <code>{done.scope}</code>: {scopeSummary(done.scope)}.</li>
                <li>Valid until {shortDate(done.expires)}. Its writes show as “{owner.name} via agent ({done.label})”.</li>
                <li>The token is in the copied text only; Stoke stores just a keyed hash of it. Revoke it any time under <Link to="/settings/agent-tokens" onClick={onClose}>Agent tokens</Link>.</li>
              </ul>
            </>}
          </div>
        ) : <>
          {!owner.signedIn && (
            <div className="agent-noacct">
              <p>A token acts as an account: the agent's writes carry your name, marked “via agent”. <b>Choose an account</b> to include one, or copy the prompt without a token (the agent can then read everything, and will ask you before it needs to write).</p>
              <button className="btn btn-sm btn-primary" onClick={() => requireAccount()}><Icon name="user" /> Choose account</button>
            </div>
          )}
          <label className="agent-field"><span className="field-label">What should your agent do?</span>
            <textarea className="input" rows={3} value={task} disabled={edited} onChange={e=>setTask(e.target.value)} placeholder="Describe the task, or keep the suggested goal below."/>
          </label>
          <div className="agent-settings">
            <label className="agent-field"><span className="field-label">Agent label</span>
              <input className="input" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} disabled={scope === NO_TOKEN} aria-describedby="agent-label-hint" />
              <span id="agent-label-hint" className="muted small">Shown as “{owner.name || "you"} via agent ({label.trim() || defaultLabel})”</span>
            </label>
            <fieldset className="agent-field agent-scopes">
              <legend className="field-label">Token scope</legend>
              {options.map((o) => (
                <label key={o.value} className={`agent-scope ${scope === o.value ? "on" : ""}`}>
                  <input type="radio" name="agent-scope" value={o.value} checked={scope === o.value} disabled={!owner.signedIn && o.value !== NO_TOKEN} onChange={() => setScope(o.value)} />
                  <span><b>{o.name}</b> <span className="muted small">{o.hint}</span></span>
                </label>
              ))}
            </fieldset>
            <label className="agent-field"><span className="field-label">Lifetime</span>
              <select className="select" value={days} onChange={(e) => setDays(Number(e.target.value))} disabled={scope === NO_TOKEN}>
                {LIFETIMES.map((d) => <option key={d} value={d}>{lifetimeName(d)}</option>)}
              </select>
            </label>
            {target.subscribe && (
              <label className="agent-field"><span className="field-label">Notify the agent of changes</span>
                <select className="select" value={subscribe} onChange={(e) => setSubscribe(e.target.value as typeof subscribe)}>
                  <option value="">No</option>
                  <option value="sse">Yes, as a stream it reads (SSE)</option>
                  <option value="rest-hook" disabled={scope === NO_TOKEN || location.port==="8798"}>Yes, POSTed to its HTTPS endpoint (rest-hook)</option>
                </select>
              </label>
            )}
            {target.subscribe && scope !== NO_TOKEN && (
              <label className="agent-check"><input type="checkbox" checked={presence} onChange={(e) => setPresence(e.target.checked)} /> Show the agent on the page while it works</label>
            )}
          </div>
          <label className="agent-field agent-text"><span className="field-label">Prompt <span className="muted small">(editable{scope !== NO_TOKEN ? `; ${TOKEN_PLACEHOLDER} becomes the new token when you copy` : ""})</span></span>
            <textarea className="input mono" value={text} rows={16} spellCheck={false} onChange={(e) => { setText(e.target.value); setEdited(true); }} />
          </label>
          {edited && text !== built && <p className="muted small">You edited the prompt, so changing the settings above no longer rewrites it. <button className="link-btn small" onClick={() => { setEdited(false); setText(built); }}>Rebuild it from the settings</button></p>}
        </>}
      </div>
      <div className="modal-foot">
        <a className="small" href={sectionUrl(location.origin, target.section)} target="_blank" rel="noreferrer">What the agent reads: /llms-full.txt?section={target.section}</a>
        <div className="grow" />
        {done ? <button className="btn btn-primary" onClick={onClose} autoFocus>Done</button> : <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={copy} disabled={busy}><Icon name="copy" /> {busy ? "Copying…" : scope === NO_TOKEN ? "Copy prompt" : "Create token and copy"}</button>
        </>}
      </div>
    </Modal>
  );
}
