// Comments, History and "All" for any resource: comments are Communications whose partOf is
// the resource, history is its `_history` diffed by its kind, and each version links to the
// Provenance the proxy wrote for it.
import React, { useEffect, useRef, useState } from "react";
import type { Change, Kind } from "../../kinds";
import type { Comment } from "../../model";
import { Link, useLocation } from "../../router";
import { addComment, attempt, deleteComment, editComment, loadComments, loadProvenance, loadRecords, loadVersions, requireAccount, useStore, type ProvInfo } from "../../store";
import { Avatar, Icon, Markdown, Spinner, UserName, timeAgo } from "../../ui";
import { MarkdownEditor } from "../MarkdownEditor";
import { ViaAgent } from "../../agent/AgentMenu";
import { useLive } from "../../live/client";
import { viaOf } from "../../agent/model";
import { FhirOnly } from "../../settings";
import { fhirPageUrl } from "./PageHeader";

/**
 * The Comments / History / All tabs under a detail page. `target` is the resource's reference ("Task/x").
 * `onRestore` offers "Restore this version" in History (the page refreshes itself from what it returns);
 * `lastSeen` marks versions saved by others since the person last looked. `?activity=history` in the
 * URL (the History link on event and track pages) opens History and scrolls to it.
 */
export function Activity<T>({ kind, target, version, space, writable, onRestore, lastSeen }: { kind: Kind<T>; target: string; version?: string; space?: string; writable: boolean; onRestore?: (versionId: string) => Promise<unknown>; lastSeen?: string }) {
  const [tab, setTab] = useState<"all" | "comments" | "history">(kind.activity.comments ? "comments" : "history");
  const tabs = kind.activity.comments ? (["all", "comments", "history"] as const) : (["history"] as const);
  const wantHistory = useLocation().query.get("activity") === "history";
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const show = () => { setTab("history"); requestAnimationFrame(() => top.current?.scrollIntoView({ block: "start" })); };
    if (wantHistory) show();
  }, [wantHistory, target]);
  return (
    <>
      <div className="tabs" role="tablist" ref={top}>
        {tabs.map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={`tab ${tab === t ? "on" : ""}`} onClick={() => setTab(t)}>
            {t === "all" ? "All" : t === "comments" ? "Comments" : "History"}
          </button>
        ))}
      </div>
      {tab !== "history" && <Comments kind={kind} target={target} version={version} space={space} writable={writable} withHistory={tab === "all"} />}
      {tab === "history" && <History kind={kind} target={target} version={version} onRestore={writable ? onRestore : undefined} lastSeen={lastSeen} />}
    </>
  );
}

export function Comments<T>({ kind, target, version, space, writable, withHistory = false }: { kind: Kind<T>; target: string; version?: string; space?: string; writable: boolean; withHistory?: boolean }) {
  const [list, setList] = useState<Comment[] | null>(null);
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const [versionsOf, setVersionsOf] = useState<string | null>(null);
  const me = useStore((s) => s.me);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setList(null); loadComments(target).then(setList).catch(() => setList([])); }, [target]);
  // Live: re-read the thread when a change about this resource is announced (src/live/client.ts),
  // or every few seconds while the stream is down. It catches edits and deletes too.
  const reload = () => {
    const sig = (cs: Comment[]) => cs.map((c) => `${c.id}@${c.raw?.meta?.versionId}`).join();
    loadComments(target, true).then((fresh) => setList((cur) => (cur && sig(cur) === sig(fresh) ? cur : fresh))).catch(() => {});
  };
  useLive({ object: target }, reload, reload);
  const post = async () => {
    if (!draft.trim() || busy) return;
    setBusy(true);
    const c = await attempt("Could not post the comment", () => addComment(target, draft.trim()));
    setBusy(false);
    if (!c) return; // keep the draft
    setList((cur) => [...(cur ?? []), c]);
    setDraft("");
    setFocused(false);
  };
  const saveEdit = async (c: Comment, text: string) => {
    const n = await attempt("Could not save the comment", () => editComment(c, text));
    if (!n) return;
    setList((cur) => (cur ?? []).map((x) => (x.id === c.id ? n : x)));
    setEdit(null);
  };
  const remove = async (c: Comment) => {
    if (!(await attempt("Could not delete the comment", () => deleteComment(c).then(() => true)))) return;
    setList((cur) => (cur ?? []).filter((x) => x.id !== c.id));
  };
  // The "All" tab interleaves the resource's versions with the comments, newest first.
  const hist = useHistory(kind, target, version, withHistory);
  const time = (iso?: string) => (iso ? Date.parse(iso) : 0);
  const rows: { at: number; c?: Comment; h?: HistItem }[] = [
    ...(list ?? []).map((c) => ({ at: time(c.created), c })),
    ...(withHistory && hist ? hist.items.map((h) => ({ at: time(h.at), h })) : []),
  ].sort((a, b) => b.at - a.at);
  return (
    <div className="comments">
      {!writable && <button className="btn" onClick={() => requireAccount()}><Icon name="comment" /> Choose an account to comment</button>}
      {writable && (
        <div className="comment-new">
          <Avatar id={me} size={32} />
          <div className="grow">
            {focused
              ? <MarkdownEditor autoFocus value={draft} onChange={setDraft} space={space} minRows={3} imageContext={target} placeholder="Add a comment… (# to reference an issue, @ to mention)" onSubmit={post} onCancel={() => { setFocused(false); setDraft(""); }} />
              : <textarea className="input" rows={1} placeholder="Add a comment…" value={draft} onFocus={() => setFocused(true)} readOnly />}
            {focused && <div className="row gap-sm"><button className="btn btn-primary btn-sm" onClick={post} disabled={!draft.trim() || busy}>{busy ? "Saving…" : "Save"}</button><button className="btn btn-sm" onClick={() => { setFocused(false); setDraft(""); }}>Cancel</button><span className="muted small">⌘↵ to save<FhirOnly> · saved as a FHIR Communication</FhirOnly></span></div>}
          </div>
        </div>
      )}
      {!list || (withHistory && !hist) ? <Spinner /> : !rows.length ? <div className="muted pad-v">No comments yet.</div> : rows.map(({ c, h }) => h ? <HistEntry key={`v${h.versionId}`} kind={kind} item={h} /> : c && (
        <div key={c.id} className="comment">
          <Avatar id={c.author} size={32} />
          <div className="grow comment-body">
            <div className="comment-head"><span><b><UserName id={c.author} link /></b><ViaAgent via={viaOf(c.raw)} /></span> <span className="muted small" title={c.created}>{timeAgo(c.created)}</span>
              {Number(c.raw?.meta?.versionId) > 1 && <> <button className="link-btn muted small comment-edited" aria-expanded={versionsOf === c.id} onClick={() => setVersionsOf(versionsOf === c.id ? null : c.id)} title={`Edited ${timeAgo(c.raw.meta.lastUpdated)}; show every version`}>(edited)</button></>}
            </div>
            {edit?.id === c.id ? (
              <div>
                <MarkdownEditor autoFocus value={edit.text} onChange={(text) => setEdit({ ...edit, text })} space={space} minRows={3} imageContext={`Communication/${c.id}`} onCancel={() => setEdit(null)} />
                <div className="row gap-sm">
                  <button className="btn btn-primary btn-sm" onClick={() => saveEdit(c, edit.text)}>Save</button>
                  <button className="btn btn-sm" onClick={() => setEdit(null)}>Cancel</button>
                </div>
              </div>
            ) : <Markdown text={c.body} space={space} />}
            {versionsOf === c.id && <CommentVersions id={c.id} space={space} />}
            {writable && c.author === me && edit?.id !== c.id && (
              <div className="comment-actions">
                <button className="link-btn small" onClick={() => setEdit({ id: c.id, text: c.body })}>Edit</button> ·{" "}
                <button className="link-btn small" onClick={() => remove(c)}>Delete</button>
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------- history ----------
export interface HistItem { versionId: string; at: string; who?: string; changes?: Change[]; via?: { device: string; label: string } } // no changes: the creating version

/** The resource's versions from `_history`, diffed pairwise by its kind: newest first, the creation last. */
export function useHistory<T>(kind: Kind<T>, target: string, version?: string, enabled = true) {
  const [versions, setVersions] = useState<any[] | null>(null);
  // Names in the diffs (people, sprints, issue keys) come from the store, so re-render when it fills in.
  useStore((s) => s.users);
  useStore((s) => s.data);
  useEffect(() => { if (enabled) loadVersions(target).then(setVersions).catch(() => setVersions([])); }, [target, version, enabled]);
  if (!versions) return null;
  const parsed = versions.map((r) => kind.parse(r));
  const items: HistItem[] = parsed.slice(1).map((v, k) => ({
    versionId: versions[k + 1].meta?.versionId, at: versions[k + 1].meta?.lastUpdated, who: kind.activity.who(v, false), via: viaOf(versions[k + 1]),
    changes: kind.activity.diff ? kind.activity.diff(parsed[k], v) : [],
  })).reverse();
  if (parsed[0]) items.push({ versionId: versions[0].meta?.versionId, at: kind.activity.created(parsed[0]) ?? versions[0].meta?.lastUpdated, who: kind.activity.who(parsed[0], true), via: viaOf(versions[0]) });
  return { versions, items };
}

/** "Provenance" (with the FHIR mark): the record the proxy wrote for a version. FHIR details only. */
const ProvLink = ({ id }: { id?: string }) => (id ? <FhirOnly> · <Link className="fhir-link" to={fhirPageUrl(`Provenance/${id}`)} title="The Provenance resource recorded for this version"><Icon name="fhir" size={12} /> Provenance</Link></FhirOnly> : null);

/** An edited comment's earlier versions, newest first (opened from "(edited)"). */
function CommentVersions({ id, space }: { id: string; space?: string }) {
  const [versions, setVersions] = useState<any[] | null>(null);
  useEffect(() => { loadVersions(`Communication/${id}`).then((vs) => setVersions([...vs].reverse())).catch(() => setVersions([])); }, [id]);
  if (!versions) return <Spinner />;
  return (
    <div className="comment-versions">
      <div className="small"><b>Earlier versions</b></div>
      {versions.slice(1).map((v) => (
        <div key={v.meta?.versionId} className="comment-version">
          <div className="muted small">Version {v.meta?.versionId} · {timeAgo(v.meta?.lastUpdated)}</div>
          <Markdown text={v.payload?.[0]?.contentString ?? ""} space={space} />
        </div>
      ))}
      <FhirOnly><Link className="fhir-link small" to={fhirPageUrl(`Communication/${id}/_history`)}><Icon name="fhir" size={12} /> Every version as FHIR</Link></FhirOnly>
    </div>
  );
}

/** A list of field changes: "Status: To Do → Done", label chips, a description diff. */
export function ChangeList({ changes }: { changes: Change[] }) {
  return <>{changes.map((c) =>
    c.text ? <DescriptionChange key={c.field} field={c.field} before={c.text[0]} after={c.text[1]} />
    : c.added ? (
      <div key={c.field} className="hist-change"><span className="muted">{c.field}:</span>{" "}
        {c.added.map((x) => <span key={"+" + x} className="hist-add">+ {x}</span>)}
        {c.removed!.map((x) => <span key={"-" + x} className="hist-remove">− {x}</span>)}
      </div>
    )
    : c.from != null ? <div key={c.field} className="hist-change"><span className="muted">{c.field}:</span> <span className="hist-from">{c.from}</span> → <span className="hist-to">{c.to}</span></div>
    : <div key={c.field} className="hist-change"><span className="muted">{c.field} changed</span></div>)}</>;
}

/**
 * A transition's recorded answers, one "question: answer" line each (sections flattened, empty ones
 * left out). `shown`: values the field changes above already show, left out here.
 */
export function RecordAnswers({ qr, shown = new Set() }: { qr: any; shown?: Set<string> }) {
  const lines: { q: string; a: string; long: boolean }[] = [];
  const text = (a: any) => {
    const k = Object.keys(a).find((x) => x.startsWith("value"));
    const v = k ? a[k] : undefined;
    if (v == null) return "";
    if (k === "valueBoolean") return v ? "Yes" : "No";
    if (k === "valueCoding") return v.display ?? v.code ?? "";
    if (k === "valueReference") return v.display ?? v.reference ?? "";
    return String(v);
  };
  const walk = (items: any[] | undefined) => {
    for (const it of items || []) {
      const as = (it.answer || []).map(text).filter(Boolean);
      if (as.length && !shown.has(as.join(", "))) lines.push({ q: it.text ?? it.linkId, a: as.join(", "), long: as.join(", ").length > 80 || as.some((x: string) => x.includes("\n")) });
      walk(it.item);
      for (const a of it.answer || []) walk(a.item);
    }
  };
  walk(qr?.item);
  if (!lines.length) return null;
  return (
    <dl className="tx-record">
      {lines.map((l, k) => <React.Fragment key={k}><dt>{l.q}</dt><dd>{l.long ? <Markdown text={l.a} /> : l.a}</dd></React.Fragment>)}
    </dl>
  );
}

/** What a transition's summary adds after "Resolve by Lloyd": ": Persuasive with Modification". */
function outcomeOf(t: NonNullable<ProvInfo["transition"]>) {
  const s = t.summary ?? "";
  const rest = s.startsWith(`${t.name} by `) ? s.slice(t.name.length + 4) : "";
  const k = rest.indexOf(": ");
  return k >= 0 ? <span>: {rest.slice(k + 2)}</span> : null;
}

export function HistEntry({ kind, item: { versionId, at, who, changes, via }, prov: p, isNew, actions, record }: { kind: Kind; item: HistItem; prov?: ProvInfo; isNew?: boolean; actions?: React.ReactNode; record?: any }) {
  // Versions written by the import scripts carry no editor. An agent token's writes say so ("via agent").
  const name = who ? <><UserName id={who} link /><ViaAgent via={via ?? p?.via} /></> : "System (import)";
  const prov = p?.id;
  const meta = <span className="muted small">{timeAgo(at)} · v{versionId}<ProvLink id={prov} /></span>;
  const tag = isNew ? <span className="new-tag" title="Saved by someone else since you last looked">new</span> : null;
  return (
    <div className={`hist-entry ${isNew ? "is-new" : ""}`}>
      <Avatar id={who} size={28} />
      <div className="grow">
        {p?.transition ? <>
          <div>{tag}<b>{name}</b> <span className="tx-name">{p.transition.name}</span>{outcomeOf(p.transition)} {meta}</div>
          {changes && <ChangeList changes={changes} />}
          {record && <RecordAnswers qr={record} shown={new Set((changes ?? []).map((c) => c.to).filter((x): x is string => Boolean(x)))} />}
        </> : !changes ? (
          <div>{tag}<b>{name}</b> created the {kind.name.toLowerCase()} {meta}</div>
        ) : <>
          <div>{tag}<b>{name}</b> {p?.restoredFrom ? <>restored version {p.restoredFrom}{changes.length ? <> (changing {changes.map((c) => c.field).join(", ")})</> : null}</> : changes.length ? <>changed {changes.map((c) => c.field).join(", ")}</> : "saved without visible changes"} {meta}</div>
          <ChangeList changes={changes} />
        </>}
        {actions}
      </div>
    </div>
  );
}

/**
 * Every version, newest first, with: "Compare" (a field-level diff between any two versions),
 * "Restore this version" (when `onRestore` is given: writes it again as a new version, refused
 * if the write rules forbid it), and a "new" tag on versions others saved after `lastSeen`.
 */
export function History<T>({ kind, target, version, onRestore, lastSeen }: { kind: Kind<T>; target: string; version?: string; onRestore?: (versionId: string) => Promise<unknown>; lastSeen?: string }) {
  const h = useHistory(kind, target, version);
  const me = useStore((s) => s.me);
  const [prov, setProv] = useState(new Map<string, ProvInfo>());
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [records, setRecords] = useState(new Map<string, any>());
  useEffect(() => { loadProvenance(target).then(setProv).catch(() => {}); }, [target, version]);
  // A transition's recorded answers: its QuestionnaireResponse (only issues have them).
  useEffect(() => { if (target.startsWith("Task/")) loadRecords(target).then(setRecords).catch(() => {}); }, [target, version]);
  if (!h) return <Spinner />;
  const newest = h.versions.at(-1)?.meta?.versionId;
  const restore = async (v: string) => {
    setBusy(true);
    await onRestore!(v);
    setBusy(false);
    setConfirm(null);
  };
  return (
    <div className="history">
      <p className="muted small">{h.versions.length} version{h.versions.length === 1 ? "" : "s"}<FhirOnly>, read from <Link className="fhir-link" to={fhirPageUrl(`${target}/_history`)}><Icon name="fhir" size={12} /> <code>GET {target}/_history</code></Link> and diffed in the browser</FhirOnly>.</p>
      {kind.activity.diff && h.versions.length > 1 && <Compare kind={kind} versions={h.versions} />}
      {h.items.map((it) => {
        const isNew = lastSeen != null && Number(it.versionId) > Number(lastSeen) && (it.who !== me || Boolean(it.via ?? prov.get(it.versionId)?.via));
        // A version in another state can't come back by a restore: the state changes only by a transition.
        const sameState = (v: any) => JSON.stringify(v?.businessStatus?.coding?.[0]?.code ?? null) === JSON.stringify(h.versions.at(-1)?.businessStatus?.coding?.[0]?.code ?? null) && v?.statusReason?.coding?.[0]?.code === h.versions.at(-1)?.statusReason?.coding?.[0]?.code;
        const restorable = !target.startsWith("Task/") || sameState(h.versions.find((v) => v.meta?.versionId === it.versionId));
        const actions = onRestore && it.versionId !== newest && restorable ? (
          confirm === it.versionId
            ? <div className="row gap-sm restore-confirm"><span className="small">Write version {it.versionId} again as a new version?</span>
                <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => restore(it.versionId)}>{busy ? "Restoring…" : "Restore"}</button>
                <button className="btn btn-sm" onClick={() => setConfirm(null)}>Cancel</button></div>
            : <button className="link-btn small" onClick={() => setConfirm(it.versionId)} title={`Make version ${it.versionId} current again (saved as a new version)`}>Restore this version</button>
        ) : null;
        const pv = prov.get(it.versionId);
        return <HistEntry key={it.versionId} kind={kind} item={it} prov={pv} isNew={isNew} actions={actions} record={pv?.transition?.record ? records.get(pv.transition.record) : undefined} />;
      })}
    </div>
  );
}

/** Field-level diff between any two versions (the kind's own diff, with a text diff for long text). */
function Compare<T>({ kind, versions }: { kind: Kind<T>; versions: any[] }) {
  const ids = versions.map((v) => v.meta?.versionId as string);
  const [open, setOpen] = useState(false);
  const [a, setA] = useState(ids[0]);
  const [b, setB] = useState(ids[ids.length - 1]);
  if (!open) return <button className="btn btn-sm compare-open" onClick={() => setOpen(true)}>Compare versions…</button>;
  const pa = versions.find((v) => v.meta?.versionId === a), pb = versions.find((v) => v.meta?.versionId === b);
  const changes = pa && pb ? kind.activity.diff!(kind.parse(pa), kind.parse(pb)) : [];
  const pick = (v: string, set: (x: string) => void, label: string) => (
    <select className="select select-sm" value={v} onChange={(e) => set(e.target.value)} aria-label={label}>
      {[...ids].reverse().map((id) => { const x = versions.find((y) => y.meta?.versionId === id); return <option key={id} value={id}>v{id} · {timeAgo(x?.meta?.lastUpdated)}</option>; })}
    </select>
  );
  return (
    <div className="compare">
      <div className="row gap-sm wrap"><b className="small">Compare</b> {pick(a, setA, "From version")} <span className="muted">→</span> {pick(b, setB, "To version")}
        <button className="link-btn small" onClick={() => { setA(b); setB(a); }}>Swap</button>
        <button className="link-btn small" onClick={() => setOpen(false)}>Close</button></div>
      <div className="compare-body">{a === b ? <span className="muted small">Pick two different versions.</span> : changes.length ? <ChangeList changes={changes} /> : <span className="muted small">No visible differences.</span>}</div>
    </div>
  );
}

type DiffLine = { op: " " | "+" | "-" | "…"; text: string };
/** Line diff (LCS over the lines between the common prefix and suffix), with one line of context each side. */
function lineDiff(a: string, b: string): DiffLine[] {
  const x = a ? a.split("\n") : [], y = b ? b.split("\n") : [];
  let p = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  let s = 0;
  while (s < x.length - p && s < y.length - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  const xm = x.slice(p, x.length - s), ym = y.slice(p, y.length - s);
  const L = Array.from({ length: xm.length + 1 }, () => new Array<number>(ym.length + 1).fill(0));
  for (let i = xm.length - 1; i >= 0; i--) for (let j = ym.length - 1; j >= 0; j--) L[i][j] = xm[i] === ym[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: DiffLine[] = [];
  if (p > 1) out.push({ op: "…", text: "" });
  if (p > 0) out.push({ op: " ", text: x[p - 1] });
  let i = 0, j = 0;
  while (i < xm.length || j < ym.length) {
    if (i < xm.length && j < ym.length && xm[i] === ym[j]) { out.push({ op: " ", text: xm[i] }); i++; j++; }
    else if (j >= ym.length || (i < xm.length && L[i + 1][j] >= L[i][j + 1])) out.push({ op: "-", text: xm[i++] });
    else out.push({ op: "+", text: ym[j++] });
  }
  if (s > 0) out.push({ op: " ", text: x[x.length - s] });
  if (s > 1) out.push({ op: "…", text: "" });
  return out;
}

function DescriptionChange({ field, before, after }: { field: string; before: string; after: string }) {
  const [open, setOpen] = useState(false);
  const lines = lineDiff(before, after);
  const plus = lines.filter((l) => l.op === "+").length, minus = lines.filter((l) => l.op === "-").length;
  const pl = (k: number) => `${k} line${k === 1 ? "" : "s"}`;
  const summary = !before ? `added (${pl(plus)})` : !after ? `removed (${pl(minus)})` : [plus && `+${pl(plus)}`, minus && `−${pl(minus)}`].filter(Boolean).join(", ");
  const cls = { "+": "add", "-": "del", " ": "ctx", "…": "gap" };
  return (
    <div className="hist-change">
      <span className="muted">{field}:</span> {summary}{" "}
      <button className="link-btn small" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "Hide diff" : "Show diff"}</button>
      {open && (
        <pre className="desc-diff">
          {lines.map((l, k) => <div key={k} className={`dl dl-${cls[l.op]}`}><span className="dl-op" aria-hidden>{l.op === "…" ? "" : l.op}</span>{l.op === "…" ? "⋯" : l.text || " "}</div>)}
        </pre>
      )}
    </div>
  );
}
