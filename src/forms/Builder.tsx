// Form builder: title, description, space, questions and sections, answer options, help
// text, show-if conditions, reorder, duplicate and delete, with a live preview, the
// draft -> active -> retired life cycle, and new versions once a form has responses. A workflow
// transition's form also gets the SDC inputs: pre-fill, calculation and show-if expressions
// (FHIRPath), where the answer goes in the issue (definition), and the item as raw JSON.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { PRIORITIES, type TrackerType } from "../model";
import { trackerById, useStore } from "../store";
import { CORE_TARGETS, fieldDefinition, issueDefinition } from "../workflow/engine";
import { SDC, type ExprKind } from "./sdc";
import { clean, countResponses, deleteForm, formVersions, saveForm, setFormStatus, validateForm, type SaveResult } from "./api";
import { ISSUE_FIELDS, checkMapping, readMapping, withMapping, type FieldMap, type IssueField, type IssueMapping } from "./extract";
import { FormFill } from "./Fill";
import {
  EXT_FORM, ITEM_TYPES, allLinkIds, optionSystem, canonicalOf, formTitle, helpOf, isPublic, isQuestion, optionLabel, questions, setExtension, slug,
  spaceOf, typeName, valueKeyOf, versionNumber, walkItems, withHelp, withSpace,
  type AnswerOption, type EnableWhen, type ItemType, type Operator, type QItem, type Questionnaire,
} from "./model";
import {
  answerKeyFor, canIndent, checkForm, conditionText, duplicateItem, indentItem, insertItem, moveItem, moveTo, outdentItem, removeItem,
  renameLinkId, uniqueLinkId, updateItem,
} from "./tree";
import { useShowFhir } from "../settings";

export interface Space { id: string; key: string; name: string }
export interface FormBuilderProps {
  /** The form to edit (any version); create a new one with api.createForm first. */
  questionnaire: Questionnaire;
  /** Spaces the form can belong to and create issues in (Group id, key, name). */
  spaces?: Space[];
  /** Called after every successful write (save, new version, publish, retire). */
  onSaved?: (q: Questionnaire, info: { newVersion: boolean }) => void;
  /** Called after a draft is deleted. */
  onDeleted?: () => void;
  /** false: show the form read-only (no account, or not allowed to edit). */
  canEdit?: boolean;
  /** A workflow transition's form: no space, public link or issue mapping; SDC inputs on every item. */
  workflowForm?: boolean;
}

const lozenge = (s: string) => <span className={`lozenge ${s === "active" ? "lozenge-done" : s === "draft" ? "lozenge-new" : "lozenge-cancelled"}`}>{s === "active" ? "Active" : s === "draft" ? "Draft" : "Retired"}</span>;

export function FormBuilder({ questionnaire, spaces = [], onSaved, onDeleted, canEdit = true, workflowForm = false }: FormBuilderProps) {
  const [saved, setSaved] = useState(questionnaire);
  const [draft, setDraft] = useState(questionnaire);
  const [open, setOpen] = useState<string | null>(null);
  const [responses, setResponses] = useState<number | null>(null);
  const [newer, setNewer] = useState<Questionnaire | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [issues, setIssues] = useState<string[]>([]);
  const [view, setView] = useState<"edit" | "preview">("edit");
  // React keys that survive linkId renames, so a card being typed into is not remounted.
  const keys = useRef(new Map<string, string>());
  const [serverCheck, setServerCheck] = useState<{ severity: string; text: string }[] | null>(null);
  const fhirOn = useShowFhir();
  useEffect(() => { setSaved(questionnaire); setDraft(questionnaire); }, [questionnaire.id, questionnaire.meta?.versionId]);
  useEffect(() => {
    let live = true;
    countResponses(canonicalOf(saved)).then((n) => live && setResponses(n)).catch(() => live && setResponses(null));
    if (saved.url) formVersions(saved.url).then((vs) => { const top = vs[vs.length - 1]; if (live) setNewer(top && versionNumber(top) > versionNumber(saved) ? top : null); }).catch(() => {});
    return () => { live = false; };
  }, [saved.id, saved.meta?.versionId]);

  const dirty = JSON.stringify(clean(draft)) !== JSON.stringify(clean(saved));
  const savedIds = useMemo(() => allLinkIds(saved), [saved]);
  // Responses refer to questions by linkId, so those of a form that has been in use are fixed.
  const idsLocked = saved.status !== "draft" || versionNumber(saved) > 1;
  const readOnly = !canEdit || saved.status === "retired" || Boolean(newer);
  const willVersion = saved.status === "active" && (responses ?? 0) > 0;
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const edit = (fn: (q: Questionnaire) => Questionnaire) => { setDraft((d) => fn(d)); setMsg(null); setServerCheck(null); };
  const after = (r: SaveResult | Questionnaire, text: string) => {
    const form = "form" in r ? r.form : r;
    setSaved(form); setDraft(form); setIssues([]);
    setMsg({ kind: "ok", text });
    onSaved?.(form, { newVersion: "newVersion" in r && r.newVersion });
  };
  async function run(what: string, fn: () => Promise<void>) {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (e: any) {
      const text = e?.status === 409 || e?.status === 412 ? "Someone else changed this form since you opened it. Reload to see their version." : e?.message ?? String(e);
      setMsg({ kind: "error", text: `${what}: ${text}` });
    } finally { setBusy(false); }
  }
  const problems = () => {
    const p = [...checkForm(draft), ...(readMapping(draft) ? checkMapping(draft, readMapping(draft)!) : [])];
    setIssues(p);
    return p;
  };
  const save = () => run("Could not save", async () => {
    if (problems().length) return;
    const r = await saveForm(draft);
    after(r, r.newVersion ? `Saved as version ${r.form.version}. Version ${saved.version} is retired; its ${responses} response${responses === 1 ? "" : "s"} still point at it.` : "Saved.");
  });
  const status = (s: Questionnaire["status"], text: string) => run("Could not change status", async () => {
    if (s === "active" && problems().length) return;
    let base = saved;
    if (dirty) { const r = await saveForm(draft); base = r.form; }
    after(await setFormStatus(base, s), text);
  });
  const remove = () => run("Could not delete", async () => {
    if (!confirm(`Delete the draft “${formTitle(saved)}”? This cannot be undone.`)) return;
    await deleteForm(saved);
    onDeleted?.();
  });
  const checkOnServer = () => run("Could not validate", async () => {
    const oo = await validateForm(draft);
    setServerCheck((oo.issue || []).filter((i: any) => !/dom-6/.test(i.diagnostics ?? "")).map((i: any) => ({ severity: i.severity, text: i.diagnostics })));
  });

  const ver = versionNumber(saved);
  return (
    <div className="fb">
      <div className="fb-bar">
        <div className="fb-bar-title min0">
          <div className="row gap-sm wrap">
            {lozenge(saved.status)}
            <span className="muted small">Version {ver}{responses != null && ` · ${responses} response${responses === 1 ? "" : "s"} to this version`}</span>
            {dirty && <span className="fb-dirty small">Unsaved changes</span>}
          </div>
        </div>
        {!readOnly && (
          <div className="fb-actions">
            <button className="btn btn-primary" disabled={busy || !dirty} onClick={save}>{willVersion && dirty ? `Save as version ${ver + 1}` : "Save"}</button>
            {saved.status === "draft" && <button className="btn" disabled={busy} onClick={() => status("active", "Published. The form now takes responses.")}>Publish</button>}
            {saved.status === "active" && <button className="btn" disabled={busy} onClick={() => status("retired", "Retired. The form no longer takes responses.")}>Retire</button>}
            {saved.status === "draft" && ver === 1 && responses === 0 && <button className="btn" disabled={busy} onClick={remove}>Delete draft</button>}
            <button className="btn" disabled={busy} onClick={checkOnServer} title={fhirOn ? "Questionnaire/$validate on the FHIR server" : "Check the form on the server"}>Validate</button>
          </div>
        )}
        {canEdit && saved.status === "retired" && !newer && <div className="fb-actions"><button className="btn" disabled={busy} onClick={() => status("active", "Reopened. The form takes responses again.")}>Reopen</button></div>}
      </div>
      {willVersion && dirty && <p className="fb-note">This version has {responses} response{responses === 1 ? "" : "s"}. Saving makes version {ver + 1} and retires version {ver}, so existing responses keep the questions they answered.</p>}
      {newer && <p className="fb-note">This is version {ver}. Version {newer.version} replaced it; edit that one instead.</p>}
      {saved.status === "retired" && !newer && <p className="fb-note">Retired forms are read-only. Reopen it to edit or take responses again.</p>}
      {msg && <p className={`ff-notice ${msg.kind}`} role={msg.kind === "error" ? "alert" : "status"}>{msg.text}</p>}
      {issues.length > 0 && (
        <div className="ff-errors" role="alert"><h2>Fix these before saving</h2><ul>{issues.map((p) => <li key={p}>{p}</li>)}</ul></div>
      )}
      {serverCheck && (
        <div className={`fb-check ${serverCheck.some((i) => i.severity === "error" || i.severity === "fatal") ? "bad" : "good"}`} role="status">
          <b>{fhirOn ? "FHIR server check (Questionnaire/$validate):" : "Server check:"}</b>{" "}
          {serverCheck.filter((i) => i.severity !== "information").length === 0 ? "no problems." : <ul>{serverCheck.filter((i) => i.severity !== "information").map((i, n) => <li key={n}><b>{i.severity}</b> {i.text}</li>)}</ul>}
        </div>
      )}
      <div className="fb-tabs" role="tablist" aria-label="Builder view">
        <button role="tab" aria-selected={view === "edit"} className={`fb-tab ${view === "edit" ? "on" : ""}`} onClick={() => setView("edit")}>Edit</button>
        <button role="tab" aria-selected={view === "preview"} className={`fb-tab ${view === "preview" ? "on" : ""}`} onClick={() => setView("preview")}>Preview</button>
      </div>
      <div className={`fb-cols show-${view}`}>
        <div className="fb-edit">
          <fieldset disabled={readOnly} className="fb-fieldset">
            <Settings q={draft} edit={edit} spaces={workflowForm ? [] : spaces} workflowForm={workflowForm} />
            <h2 className="fb-h">Questions</h2>
            <SdcContext.Provider value={workflowForm}>
              <ItemList items={draft.item} parent={null} q={draft} edit={edit} open={open} setOpen={setOpen} savedIds={savedIds} idsLocked={idsLocked} keys={keys.current} />
            </SdcContext.Provider>
            <AddBar q={draft} edit={edit} setOpen={setOpen} />
            {!workflowForm && <MappingEditor q={draft} edit={edit} spaces={spaces} />}
          </fieldset>
        </div>
        <aside className="fb-preview" aria-label="Preview">
          <div className="fb-preview-inner">
            <div className="fb-preview-label muted small">Preview</div>
            <FormFill questionnaire={clean(draft)} mode="preview" />
          </div>
        </aside>
      </div>
    </div>
  );
}

type Edit = (fn: (q: Questionnaire) => Questionnaire) => void;

function Settings({ q, edit, spaces, workflowForm }: { q: Questionnaire; edit: Edit; spaces: Space[]; workflowForm?: boolean }) {
  return (
    <section className="fb-card fb-settings" aria-label="Form settings">
      <label className="fb-field"><span className="fb-label">Title</span>
        <input className="input fb-title-input" value={q.title ?? ""} onChange={(e) => edit((d) => ({ ...d, title: e.target.value }))} />
      </label>
      <label className="fb-field"><span className="fb-label">Description <span className="muted">(Markdown, shown above the questions)</span></span>
        <textarea className="input" rows={3} value={q.description ?? ""} onChange={(e) => edit((d) => ({ ...d, description: e.target.value }))} />
      </label>
      <div className="row wrap gap">
        {spaces.length > 0 && (
          <label className="fb-field fb-inline"><span className="fb-label">Space</span>
            <select className="select" aria-label="Space" value={spaceOf(q) ?? ""} onChange={(e) => edit((d) => withSpace(d, e.target.value || undefined))}>
              <option value="">None</option>
              {spaces.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.key})</option>)}
            </select>
          </label>
        )}
        {!workflowForm && <label className="check-label fb-check-label">
          <input type="checkbox" checked={isPublic(q)} onChange={(e) => edit((d) => setExtension(d, EXT_FORM.public, e.target.checked ? { valueBoolean: true } : undefined))} />
          Anyone with the link can respond, without an account
        </label>}
      </div>
    </section>
  );
}

function newItem(q: Questionnaire, type: ItemType): QItem {
  const base = type === "group" ? "section" : type === "display" ? "text" : "question";
  const linkId = uniqueLinkId(q, base);
  return type === "choice" || type === "open-choice"
    ? { linkId, type, text: "", answerOption: [{ valueCoding: { system: optionSystem(q), code: "option-1", display: "Option 1" } }] }
    : { linkId, type, text: type === "group" ? "New section" : "" };
}

function AddBar({ q, edit, setOpen, intoGroup }: { q: Questionnaire; edit: Edit; setOpen: (id: string) => void; intoGroup?: string }) {
  const add = (type: ItemType) => {
    const it = newItem(q, type);
    edit((d) => insertItem(d, it, { intoGroup }));
    setOpen(it.linkId);
    requestAnimationFrame(() => document.getElementById(`fb-text-${it.linkId}`)?.focus());
  };
  return (
    <div className="fb-add">
      <button type="button" className="btn btn-sm" onClick={() => add("string")}>+ Question</button>
      {!intoGroup && <button type="button" className="btn btn-sm" onClick={() => add("group")}>+ Section</button>}
      <button type="button" className="btn btn-sm" onClick={() => add("display")}>+ Text block</button>
    </div>
  );
}

interface ListProps { items?: QItem[]; parent: QItem | null; q: Questionnaire; edit: Edit; open: string | null; setOpen: (id: string | null) => void; savedIds: Set<string>; idsLocked: boolean; keys: Map<string, string> }

let dragging: string | null = null;
let keySeq = 0;
/** The React key of an item: its linkId, or the key it had before being renamed (never shared with another item). */
function uiKey(keys: Map<string, string>, linkId: string) {
  const k = keys.get(linkId);
  if (k) return k;
  for (const [id, v] of keys) if (v === linkId && id !== linkId) { const fresh = `${linkId}~${++keySeq}`; keys.set(linkId, fresh); return fresh; }
  return linkId;
}
function ItemList(p: ListProps) {
  const items = (p.items || []).filter((i) => !(p.parent && isQuestion(p.parent) && i.type === "display"));
  if (!items.length) return p.parent ? null : <p className="muted fb-empty">No questions yet. Add one below.</p>;
  return (
    <ol className="fb-list">
      {items.map((i, n) => <ItemCard key={uiKey(p.keys, i.linkId)} {...p} item={i} index={n} count={items.length} />)}
    </ol>
  );
}

function ItemCard({ item, index, count, q, edit, open, setOpen, savedIds, idsLocked, parent, keys }: ListProps & { item: QItem; index: number; count: number }) {
  const isOpen = open === item.linkId;
  const [over, setOver] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  const move = (d: number) => { edit((x) => moveItem(x, item.linkId, d)); requestAnimationFrame(() => document.getElementById(`fb-sum-${item.linkId}`)?.focus()); };
  const isNew = !savedIds.has(item.linkId);
  const conds = item.enableWhen?.length ?? 0;
  const byId = new Map<string, QItem>();
  walkItems(q.item, (i) => byId.set(i.linkId, i));
  return (
    <li ref={ref} className={`fb-item fb-type-${item.type} ${isOpen ? "open" : ""} ${over ? "drop-over" : ""}`}
      onDragOver={(e) => { if (dragging && dragging !== item.linkId) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setOver(false); if (dragging) edit((x) => moveTo(x, dragging!, { beforeId: item.linkId })); dragging = null; }}>
      <div className="fb-sum">
        <span className="fb-handle" draggable aria-hidden title="Drag to reorder"
          onDragStart={(e) => { dragging = item.linkId; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", item.linkId); ref.current && e.dataTransfer.setDragImage(ref.current, 12, 12); }}
          onDragEnd={() => { dragging = null; }}>⋮⋮</span>
        <button type="button" id={`fb-sum-${item.linkId}`} className="fb-sum-btn min0" aria-expanded={isOpen} aria-controls={`fb-ed-${item.linkId}`}
          onClick={() => setOpen(isOpen ? null : item.linkId)}
          onKeyDown={(e) => {
            if (e.altKey && e.key === "ArrowUp") { e.preventDefault(); move(-1); }
            else if (e.altKey && e.key === "ArrowDown") { e.preventDefault(); move(1); }
          }}
          title="Alt+↑ / Alt+↓ to move">
          <span className="fb-type-tag">{typeName(item.type)}{item.repeats ? (item.type === "group" ? ", repeats" : ", several") : ""}</span>
          <span className="fb-sum-text ellipsis">{item.text || <span className="muted">{item.type === "group" ? "Untitled section" : "No text yet"}</span>}{item.required && <span className="ff-req" aria-label="required"> *</span>}</span>
          {conds > 0 && <span className="fb-cond-tag" title={item.enableWhen!.map((e) => conditionText(e, byId.get(e.question))).join(item.enableBehavior === "any" ? " or " : " and ")}>Shown if…</span>}
        </button>
        <div className="fb-sum-actions">
          <button type="button" className="icon-btn" aria-label={`Move “${item.text || item.linkId}” up`} disabled={index === 0} onClick={() => move(-1)}>↑</button>
          <button type="button" className="icon-btn" aria-label={`Move “${item.text || item.linkId}” down`} disabled={index === count - 1} onClick={() => move(1)}>↓</button>
        </div>
      </div>
      {isOpen && (
        <div className="fb-editor" id={`fb-ed-${item.linkId}`}>
          <ItemEditor item={item} q={q} edit={edit} isNew={isNew} idsLocked={idsLocked} setOpen={setOpen} parent={parent} keys={keys} />
        </div>
      )}
      {item.type === "group" && (
        <div className="fb-children">
          <ItemList items={item.item} parent={item} q={q} edit={edit} open={open} setOpen={setOpen} savedIds={savedIds} idsLocked={idsLocked} keys={keys} />
          <AddBar q={q} edit={edit} setOpen={setOpen} intoGroup={item.linkId} />
        </div>
      )}
    </li>
  );
}

function ItemEditor({ item, q, edit, isNew, idsLocked, setOpen, parent, keys }: { item: QItem; q: Questionnaire; edit: Edit; isNew: boolean; idsLocked: boolean; setOpen: (id: string | null) => void; parent: QItem | null; keys: Map<string, string> }) {
  const id = item.linkId;
  const rekey = (from: string, to: string) => { if (from !== to) { keys.set(to, keys.get(from) ?? from); keys.delete(from); } };
  const set = (patch: Partial<QItem>) => edit((d) => updateItem(d, id, (i) => ({ ...i, ...patch })));
  const [linkIdText, setLinkIdText] = useState(id);
  useEffect(() => setLinkIdText(id), [id]);
  const [autoId, setAutoId] = useState(isNew);
  const lockedId = idsLocked && !isNew;
  const q2 = isQuestion(item);
  const choice = item.type === "choice" || item.type === "open-choice";
  const setText = (text: string) => {
    // A new question's ID follows its text until saved or edited by hand, so IDs stay readable.
    if (autoId && q2) {
      const base = slug(text, 32) || "question";
      const next = base === id || id.startsWith(`${base}-`) && /^\d+$/.test(id.slice(base.length + 1)) ? id : uniqueLinkId(q, base);
      rekey(id, next);
      edit((d) => renameLinkId(updateItem(d, id, (i) => ({ ...i, text })), id, next));
      if (next !== id) setOpen(next);
    } else set({ text });
  };
  const changeType = (type: ItemType) => {
    edit((d) => updateItem(d, id, (i) => {
      const out: QItem = { ...i, type };
      if (type === "choice" || type === "open-choice") out.answerOption = i.answerOption?.length ? i.answerOption : [{ valueCoding: { system: optionSystem(q), code: "option-1", display: "Option 1" } }];
      else delete out.answerOption;
      if (type === "display") { delete out.required; delete out.repeats; delete out.item; }
      if (type === "group" && i.type !== "group") delete out.item;
      if (type !== "group" && i.type === "group") delete out.item;
      return out;
    }));
  };
  const commitLinkId = () => {
    const v = linkIdText.trim();
    if (!v || v === id) { setLinkIdText(id); return; }
    if (!/^[A-Za-z0-9._\-]{1,64}$/.test(v) || allLinkIds(q).has(v)) { setLinkIdText(id); alert(`“${v}” can't be used: IDs must be unique and use only letters, digits, “.”, “-” and “_”.`); return; }
    setAutoId(false);
    rekey(id, v);
    edit((d) => renameLinkId(d, id, v));
    setOpen(v);
  };
  const repeatsLabel = item.type === "group" ? "Repeating section (people can add more than one)" : choice ? "Allow several answers (checkboxes)" : "Allow several answers";
  return (
    <div className="fb-ed">
      <label className="fb-field"><span className="fb-label">{item.type === "group" ? "Section title" : item.type === "display" ? "Text" : "Question"}</span>
        <textarea id={`fb-text-${id}`} className="input" rows={item.type === "display" ? 3 : 1} value={item.text ?? ""} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="row wrap gap">
        <label className="fb-field fb-inline"><span className="fb-label">Type</span>
          <select className="select" aria-label="Type" value={item.type} onChange={(e) => changeType(e.target.value as ItemType)}>
            {ITEM_TYPES.map((t) => <option key={t.id} value={t.id}>{t.name}{t.hint ? ` (${t.hint.toLowerCase()})` : ""}</option>)}
          </select>
        </label>
        <label className="fb-field fb-inline"><span className="fb-label">ID <span className="muted">(linkId)</span></span>
          <input className="input mono fb-linkid" value={linkIdText} disabled={lockedId} onChange={(e) => { setLinkIdText(e.target.value); }} onBlur={commitLinkId}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitLinkId(); } }}
            title={lockedId ? "Responses refer to this question by its ID, so it can't change" : undefined} aria-describedby={lockedId ? `fb-idlock-${id}` : undefined} />
          {lockedId && <span className="muted small" id={`fb-idlock-${id}`}>Fixed: responses use it</span>}
        </label>
      </div>
      {item.type !== "display" && (
        <div className="row wrap gap">
          <label className="check-label"><input type="checkbox" checked={!!item.required} onChange={(e) => set({ required: e.target.checked || undefined })} /> Required</label>
          {item.type !== "boolean" && <label className="check-label"><input type="checkbox" checked={!!item.repeats} onChange={(e) => set({ repeats: e.target.checked || undefined })} /> {repeatsLabel}</label>}
        </div>
      )}
      {q2 && (
        <label className="fb-field"><span className="fb-label">Help text <span className="muted">(shown under the question)</span></span>
          <input className="input" value={helpOf(item) ?? ""} onChange={(e) => edit((d) => updateItem(d, id, (i) => withHelp(i, e.target.value)))} />
        </label>
      )}
      {choice && <OptionsEditor item={item} edit={edit} system={optionSystem(q)} />}
      {(item.type === "string" || item.type === "text") && (
        <label className="fb-field fb-inline"><span className="fb-label">Max length</span>
          <input className="input fb-num" inputMode="numeric" value={item.maxLength ?? ""} onChange={(e) => { const n = parseInt(e.target.value, 10); set({ maxLength: n > 0 ? n : undefined }); }} />
        </label>
      )}
      <ConditionsEditor item={item} q={q} edit={edit} />
      <SdcEditor item={item} edit={edit} />
      <div className="fb-ed-actions">
        <button type="button" className="btn btn-sm" onClick={() => { let nid: string | undefined; edit((d) => { const r = duplicateItem(d, id); nid = r.newId; return r.q; }); requestAnimationFrame(() => nid && setOpen(nid)); }}>Duplicate</button>
        {canIndent(q, id) && <button type="button" className="btn btn-sm" onClick={() => edit((d) => indentItem(d, id))}>Move into section above</button>}
        {parent && parent.type === "group" && <button type="button" className="btn btn-sm" onClick={() => edit((d) => outdentItem(d, id))}>Move out of section</button>}
        <button type="button" className="btn btn-sm fb-delete" onClick={() => {
          let dropped = 0;
          edit((d) => { const r = removeItem(d, id); dropped = r.droppedConditions; return r.q; });
          setOpen(null);
          if (dropped) requestAnimationFrame(() => alert(`Removed ${dropped} show-if condition${dropped === 1 ? "" : "s"} that depended on it.`));
        }}>Delete</button>
      </div>
    </div>
  );
}

const SdcContext = React.createContext(false);
const EXPRS: { kind: ExprKind; label: string; hint: string }[] = [
  { kind: "initialExpression", label: "Pre-fill", hint: "e.g. %issue.description, or today()" },
  { kind: "calculatedExpression", label: "Calculate (read-only)", hint: "e.g. %resource.repeat(item).where(linkId='a').answer.value" },
  { kind: "enableWhenExpression", label: "Show only if", hint: "true or false, e.g. ….answer.value.code = 'not-persuasive'" },
  { kind: "answerExpression", label: "Choices from", hint: "Codings or text" },
];
/**
 * SDC inputs for a transition form's item: the FHIRPath expressions (%issue, %user, %space, %resource
 * = the response so far), where the answer goes in the issue, and the whole item as JSON for anything
 * else (a variable, several conditions).
 */
function SdcEditor({ item, edit }: { item: QItem; edit: Edit }) {
  const on = React.useContext(SdcContext);
  const fieldSets = useStore((s) => s.fieldSets);
  const [json, setJson] = useState<string | null>(null);
  const [jsonErr, setJsonErr] = useState<string | null>(null);
  if (!on || item.type === "display") return null;
  const exprOf = (kind: ExprKind) => (item.extension || []).find((e: any) => e.url === SDC[kind])?.valueExpression?.expression ?? "";
  const setExpr = (kind: ExprKind, expression: string) => edit((d) => updateItem(d, item.linkId, (i) => {
    const extension = (i.extension || []).filter((e: any) => e.url !== SDC[kind]);
    if (expression.trim()) extension.push({ url: SDC[kind], valueExpression: { language: "text/fhirpath", expression } });
    return { ...i, extension: extension.length ? extension : undefined };
  }));
  const fields = [...new Map(fieldSets.flatMap((f) => f.fields).map((f) => [f.key, f])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const targets = [
    ...Object.entries(CORE_TARGETS).map(([path, name]) => ({ value: issueDefinition(path), label: name })),
    ...fields.map((f) => ({ value: fieldDefinition(f.key), label: `${f.name} (field ${f.key})` })),
  ];
  const known = !item.definition || targets.some((t) => t.value === item.definition);
  return (
    <details className="fb-sdc" open={Boolean(item.definition || EXPRS.some((x) => exprOf(x.kind)))}>
      <summary>Workflow: pre-fill, calculate, show-if, where it goes</summary>
      {item.type !== "group" && (
        <label className="fb-field"><span className="fb-label">Fills in the issue <span className="muted">(definition)</span></span>
          <select className="select" value={item.definition ?? ""} onChange={(e) => edit((d) => updateItem(d, item.linkId, (i) => ({ ...i, definition: e.target.value || undefined })))}>
            <option value="">Nothing: kept with the transition only</option>
            {!known && <option value={item.definition}>{item.definition}</option>}
            {targets.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </label>
      )}
      {EXPRS.filter((x) => item.type !== "group" || x.kind === "enableWhenExpression").map((x) => (
        <label key={x.kind} className="fb-field"><span className="fb-label">{x.label} <span className="muted">(FHIRPath; {x.hint})</span></span>
          <input className="input mono" value={exprOf(x.kind)} onChange={(e) => setExpr(x.kind, e.target.value)} spellCheck={false} />
        </label>
      ))}
      {json == null ? <button type="button" className="link-btn small" onClick={() => { setJson(JSON.stringify(item, null, 2)); setJsonErr(null); }}>Edit as JSON</button> : (
        <div className="fb-field">
          <span className="fb-label">Item as JSON <span className="muted">(linkId must stay {item.linkId})</span></span>
          <textarea className="input mono" rows={10} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
          {jsonErr && <span className="ff-error">{jsonErr}</span>}
          <div className="row gap-sm">
            <button type="button" className="btn btn-sm" onClick={() => {
              try {
                const v = JSON.parse(json);
                if (v.linkId !== item.linkId) throw new Error(`linkId must stay ${item.linkId}`);
                edit((d) => updateItem(d, item.linkId, () => v));
                setJson(null);
              } catch (e: any) { setJsonErr(e.message); }
            }}>Apply</button>
            <button type="button" className="btn btn-sm" onClick={() => setJson(null)}>Cancel</button>
          </div>
        </div>
      )}
    </details>
  );
}

function OptionsEditor({ item, edit, system }: { item: QItem; edit: Edit; system: string }) {
  const opts = item.answerOption || [];
  const kind = (opts[0] && valueKeyOf(opts[0])) || "valueCoding";
  const setOpts = (answerOption: AnswerOption[]) => edit((d) => updateItem(d, item.linkId, (i) => ({ ...i, answerOption })));
  const codes = new Set(opts.map((o) => o.valueCoding?.code));
  const freshCode = (label: string) => { const b = slug(label, 30) || "option"; if (!codes.has(b)) return b; for (let n = 2; ; n++) if (!codes.has(`${b}-${n}`)) return `${b}-${n}`; };
  const setLabel = (n: number, label: string) => setOpts(opts.map((o, i) => {
    if (i !== n) return o;
    if (kind === "valueInteger") { const v = parseInt(label, 10); return { ...o, valueInteger: Number.isNaN(v) ? 0 : v }; }
    if (kind === "valueString") return { ...o, valueString: label };
    // Keep the code once chosen: responses store it. Only the label changes.
    return { ...o, valueCoding: { ...o.valueCoding, display: label } };
  }));
  const add = () => {
    const label = `Option ${opts.length + 1}`;
    const o: AnswerOption = kind === "valueInteger" ? { valueInteger: Math.max(0, ...opts.map((x) => x.valueInteger ?? 0)) + 1 } : kind === "valueString" ? { valueString: label } : { valueCoding: { system: opts[0]?.valueCoding?.system ?? system, code: freshCode(label), display: label } };
    setOpts([...opts, o]);
    requestAnimationFrame(() => { const el = document.getElementById(`fb-opt-${item.linkId}-${opts.length}`) as HTMLInputElement | null; el?.focus(); el?.select(); });
  };
  const move = (n: number, d: number) => { const a = [...opts]; const [x] = a.splice(n, 1); a.splice(n + d, 0, x); setOpts(a); };
  return (
    <fieldset className="fb-sub">
      <legend className="fb-label">Answer options</legend>
      <ol className="fb-opts">
        {opts.map((o, n) => (
          <li key={n} className="fb-opt">
            <input id={`fb-opt-${item.linkId}-${n}`} className="input" aria-label={`Option ${n + 1}`} inputMode={kind === "valueInteger" ? "numeric" : undefined}
              value={kind === "valueCoding" ? o.valueCoding?.display ?? "" : optionLabel(o)} onChange={(e) => setLabel(n, e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (n === opts.length - 1) add(); else document.getElementById(`fb-opt-${item.linkId}-${n + 1}`)?.focus(); } }} />
            {kind === "valueCoding" && <span className="mono muted small fb-code" title="Code stored in responses">{o.valueCoding?.code}</span>}
            <label className="check-label small" title="Selected when the form opens"><input type="checkbox" checked={!!o.initialSelected} onChange={(e) => setOpts(opts.map((x, i) => (i === n ? { ...x, initialSelected: e.target.checked || undefined } : x)))} /> Default</label>
            <button type="button" className="icon-btn" aria-label={`Move option ${n + 1} up`} disabled={n === 0} onClick={() => move(n, -1)}>↑</button>
            <button type="button" className="icon-btn" aria-label={`Move option ${n + 1} down`} disabled={n === opts.length - 1} onClick={() => move(n, 1)}>↓</button>
            <button type="button" className="icon-btn" aria-label={`Remove option ${n + 1}`} disabled={opts.length === 1} onClick={() => setOpts(opts.filter((_, i) => i !== n))}>×</button>
          </li>
        ))}
      </ol>
      <button type="button" className="btn btn-sm" onClick={add}>+ Option</button>
      <span className="muted small fb-hint"> Six or fewer show as buttons; more as a dropdown.</span>
    </fieldset>
  );
}

const OPS: { id: string; name: string; types?: string[] }[] = [
  { id: "=", name: "is" }, { id: "!=", name: "is not" }, { id: "answered", name: "is answered" }, { id: "unanswered", name: "is not answered" },
  { id: ">", name: "is more than", types: ["integer", "decimal", "date", "dateTime"] }, { id: "<", name: "is less than", types: ["integer", "decimal", "date", "dateTime"] },
  { id: ">=", name: "is at least", types: ["integer", "decimal", "date", "dateTime"] }, { id: "<=", name: "is at most", types: ["integer", "decimal", "date", "dateTime"] },
];
const opOf = (e: EnableWhen) => (e.operator === "exists" ? (e.answerBoolean ? "answered" : "unanswered") : e.operator);

function ConditionsEditor({ item, q, edit }: { item: QItem; q: Questionnaire; edit: Edit }) {
  const conds = item.enableWhen || [];
  // Any question except this item and what is inside it.
  const inside = new Set<string>();
  walkItems([item], (i) => inside.add(i.linkId));
  const candidates = questions(q).map((x) => x.item).filter((i) => !inside.has(i.linkId));
  const byId = new Map(candidates.map((i) => [i.linkId, i]));
  const setConds = (enableWhen: EnableWhen[]) => edit((d) => updateItem(d, item.linkId, (i) => ({
    ...i, enableWhen: enableWhen.length ? enableWhen : undefined, enableBehavior: enableWhen.length > 1 ? i.enableBehavior ?? "all" : undefined,
  })));
  const defaultFor = (t: QItem): EnableWhen => {
    const k = answerKeyFor(t);
    if (t.type === "boolean") return { question: t.linkId, operator: "=", answerBoolean: true };
    if (t.answerOption?.[0] && k) { const vk = valueKeyOf(t.answerOption[0])!; return { question: t.linkId, operator: "=", [k]: (t.answerOption[0] as any)[vk] } as EnableWhen; }
    return { question: t.linkId, operator: "exists", answerBoolean: true };
  };
  const setAt = (n: number, e: EnableWhen) => setConds(conds.map((c, i) => (i === n ? e : c)));
  if (!candidates.length) return null;
  return (
    <fieldset className="fb-sub">
      <legend className="fb-label">Show only if</legend>
      {conds.length > 1 && (
        <label className="fb-inline-text">Show when{" "}
          <select className="select select-sm" aria-label="Show when all or any conditions are true" value={item.enableBehavior ?? "all"} onChange={(e) => edit((d) => updateItem(d, item.linkId, (i) => ({ ...i, enableBehavior: e.target.value as "all" | "any" })))}>
            <option value="all">all</option><option value="any">any</option>
          </select>{" "}of these are true:
        </label>
      )}
      {conds.length === 0 && <p className="muted small fb-hint">Always shown.</p>}
      <ul className="fb-conds">
        {conds.map((c, n) => {
          const t = byId.get(c.question);
          const op = opOf(c);
          const k = t ? answerKeyFor(t) : undefined;
          const setOp = (o: string) => {
            if (o === "answered" || o === "unanswered") return setAt(n, { question: c.question, operator: "exists", answerBoolean: o === "answered" });
            const base = c.operator === "exists" && t ? defaultFor(t) : c;
            setAt(n, { ...base, operator: o as Operator });
          };
          return (
            <li key={n} className="fb-cond">
              <select className="select select-sm fb-cond-q" aria-label={`Condition ${n + 1}: question`} value={c.question} onChange={(e) => setAt(n, defaultFor(byId.get(e.target.value)!))}>
                {!t && <option value={c.question}>{c.question} (missing)</option>}
                {candidates.map((i) => <option key={i.linkId} value={i.linkId}>{(i.text || i.linkId).slice(0, 60)}</option>)}
              </select>
              <select className="select select-sm" aria-label={`Condition ${n + 1}: test`} value={op} onChange={(e) => setOp(e.target.value)}>
                {OPS.filter((o) => !o.types || (t && o.types.includes(t.type))).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              {c.operator !== "exists" && t && k && <ConditionValue cond={c} target={t} answerKey={k} label={`Condition ${n + 1}: answer`} onChange={(e) => setAt(n, e)} />}
              <button type="button" className="icon-btn" aria-label={`Remove condition ${n + 1}`} onClick={() => setConds(conds.filter((_, i) => i !== n))}>×</button>
            </li>
          );
        })}
      </ul>
      <button type="button" className="btn btn-sm" onClick={() => setConds([...conds, defaultFor(candidates[0])])}>+ Condition</button>
    </fieldset>
  );
}

function ConditionValue({ cond, target, answerKey, label, onChange }: { cond: EnableWhen; target: QItem; answerKey: string; label: string; onChange: (e: EnableWhen) => void }) {
  const { question, operator } = cond;
  const put = (v: any) => onChange({ question, operator, [answerKey]: v } as EnableWhen);
  const cur = (cond as any)[answerKey];
  if (target.type === "boolean") {
    return <select className="select select-sm" aria-label={label} value={cur === false ? "no" : "yes"} onChange={(e) => put(e.target.value === "yes")}><option value="yes">Yes</option><option value="no">No</option></select>;
  }
  if (target.answerOption?.length) {
    const vk = valueKeyOf(target.answerOption[0])!;
    const idx = target.answerOption.findIndex((o) => (vk === "valueCoding" ? (o.valueCoding?.code === cur?.code) : (o as any)[vk] === cur));
    return (
      <select className="select select-sm" aria-label={label} value={idx} onChange={(e) => { const o: any = target.answerOption![+e.target.value]; put(vk === "valueCoding" ? { code: o.valueCoding.code, ...(o.valueCoding.system ? { system: o.valueCoding.system } : {}), display: o.valueCoding.display } : o[vk]); }}>
        {idx < 0 && <option value={-1}>Choose…</option>}
        {target.answerOption.map((o, n) => <option key={n} value={n}>{optionLabel(o)}</option>)}
      </select>
    );
  }
  const num = answerKey === "answerInteger" || answerKey === "answerDecimal";
  const type = answerKey === "answerDate" ? "date" : answerKey === "answerDateTime" ? "datetime-local" : "text";
  return <input className="input fb-cond-val" aria-label={label} type={type} inputMode={num ? "decimal" : undefined} value={cur ?? ""}
    onChange={(e) => put(num ? (e.target.value === "" ? undefined : Number(e.target.value)) : answerKey === "answerDateTime" && e.target.value ? `${e.target.value}:00Z` : e.target.value)} />;
}

// ---------- create an issue on submit ----------
// Fixed values a mapping may use: the types of the tracker the issue goes in (the space's first), and the priorities.
const targetValues = (types: TrackerType[]): Partial<Record<IssueField, { id: string; name: string }[]>> => ({ type: types.filter((t) => t.pickable && t.code !== "subtask" && t.code !== "epic").map((t) => ({ id: t.code, name: t.name })), priority: PRIORITIES });

function MappingEditor({ q, edit, spaces }: { q: Questionnaire; edit: Edit; spaces: Space[] }) {
  const m = readMapping(q);
  const set = (next?: IssueMapping) => edit((d) => withMapping(d, next));
  const qs = questions(q).map((x) => x.item);
  const enabled = Boolean(m);
  const field = (t: IssueField) => m?.fields.find((f) => f.target === t);
  const setField = (t: IssueField, f?: Omit<FieldMap, "target">) => {
    if (!m) return;
    const fields = m.fields.filter((x) => x.target !== t);
    if (f && (f.linkId || f.template || f.value)) fields.push({ target: t, ...f });
    fields.sort((a, b) => ISSUE_FIELDS.findIndex((x) => x.id === a.target) - ISSUE_FIELDS.findIndex((x) => x.id === b.target));
    set({ ...m, fields });
  };
  const mapSpace = spaces.find((s) => s.key === (m?.space ?? spaces.find((x) => x.id === spaceOf(q))?.key));
  const types = useStore((s) => trackerById(s.spaces.find((x) => x.id === mapSpace?.id)?.trackers[0], s)?.types ?? []);
  const problems = m ? checkMapping(q, m, types) : [];
  const defaultSpace = spaces.find((s) => s.id === spaceOf(q))?.key ?? spaces[0]?.key;
  return (
    <section className="fb-card fb-mapping" aria-label="Create an issue on submit">
      <label className="check-label">
        <input type="checkbox" checked={enabled} onChange={(e) => set(e.target.checked ? { space: defaultSpace, fields: [], labels: ["from-form"], appendAnswers: true } : undefined)} />
        <b>Create an issue from each submitted response</b>
      </label>
      {m && (
        <div className="fb-map">
          {spaces.length > 0 && (
            <label className="fb-field fb-inline"><span className="fb-label">In space</span>
              <select className="select" aria-label="Create issues in space" value={m.space ?? ""} onChange={(e) => set({ ...m, space: e.target.value || undefined })}>
                {spaces.map((s) => <option key={s.key} value={s.key}>{s.name} ({s.key})</option>)}
              </select>
            </label>
          )}
          {(["summary", "description", "type", "priority", "labels"] as IssueField[]).map((t) => (
            <FieldRow key={t} target={t} f={field(t)} qs={qs} values={targetValues(types)[t]} onChange={(f) => setField(t, f)} />
          ))}
          <label className="fb-field"><span className="fb-label">Labels on every issue <span className="muted">(comma separated)</span></span>
            <input className="input" value={(m.labels || []).join(", ")} onChange={(e) => set({ ...m, labels: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} />
          </label>
          <label className="check-label"><input type="checkbox" checked={!!m.appendAnswers} onChange={(e) => set({ ...m, appendAnswers: e.target.checked || undefined })} /> Add all answers to the description as a table</label>
          {problems.length > 0 && <ul className="fb-map-problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        </div>
      )}
    </section>
  );
}

function FieldRow({ target, f, qs, values, onChange }: { target: IssueField; f?: FieldMap; qs: QItem[]; values?: { id: string; name: string }[]; onChange: (f?: Omit<FieldMap, "target">) => void }) {
  const name = ISSUE_FIELDS.find((x) => x.id === target)!.name;

  const src = f?.linkId ? `q:${f.linkId}` : f?.template != null ? "template" : f?.value ? "fixed" : "";
  const q = f?.linkId ? qs.find((i) => i.linkId === f.linkId) : undefined;
  const textish = (i: QItem) => target === "summary" || target === "description" ? i.type !== "boolean" : target === "labels" ? i.type === "choice" || i.type === "open-choice" || i.type === "string" : i.type === "choice" || i.type === "open-choice";
  return (
    <div className="fb-maprow">
      <label className="fb-field fb-inline"><span className="fb-label">{name}</span>
        <select className="select" aria-label={`Issue ${name.toLowerCase()} comes from`} value={src} onChange={(e) => {
          const v = e.target.value;
          if (!v) onChange(undefined);
          else if (v === "fixed") onChange({ value: values?.[0]?.id ?? "" });
          else if (v === "template") onChange({ template: "" });
          else onChange({ linkId: v.slice(2), ...(f?.value && values ? { value: f.value } : {}) });
        }}>
          <option value="">{target === "type" ? "Task (default)" : target === "priority" ? "Medium (default)" : "Not set"}</option>
          {qs.filter(textish).map((i) => <option key={i.linkId} value={`q:${i.linkId}`}>From “{(i.text || i.linkId).slice(0, 50)}”</option>)}
          {values && <option value="fixed">Always…</option>}
          {(target === "summary" || target === "description") && <option value="template">Template…</option>}
        </select>
      </label>
      {src === "fixed" && values && (
        <select className="select" aria-label={`${name} value`} value={f!.value} onChange={(e) => onChange({ value: e.target.value })}>
          {values.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
      )}
      {src === "template" && <input className="input" aria-label={`${name} template`} placeholder="e.g. {summary} ({version})" value={f!.template} onChange={(e) => onChange({ template: e.target.value })} />}
      {q && values && q.answerOption && (
        <div className="fb-valuemap">
          {q.answerOption.map((o, n) => {
            const from = o.valueCoding?.code ?? optionLabel(o);
            const to = f?.map?.find((x) => x.from === from)?.to ?? "";
            return (
              <label key={n} className="fb-valuemap-row"><span className="ellipsis">{optionLabel(o)}</span> →{" "}
                <select className="select select-sm" aria-label={`${name} when the answer is ${optionLabel(o)}`} value={to} onChange={(e) => {
                  const map = (f?.map || []).filter((x) => x.from !== from);
                  if (e.target.value) map.push({ from, to: e.target.value });
                  onChange({ linkId: f!.linkId, map, ...(f?.value ? { value: f.value } : {}) });
                }}>
                  <option value="">{target === "type" ? "Task" : "Medium"} (default)</option>
                  {values.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
