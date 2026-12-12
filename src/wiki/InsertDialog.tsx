// One insertion surface for both editing modes. In particular, live lists are
// authored as the same fenced blocks consumed by the reader, agents and $render.
import React, { useEffect, useState } from "react";
import { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { Icon, Modal } from "../ui";
import { fetchRefIssues, refIssue, useRefTick } from "../store";
import { statusLabel } from "../model";
import { checkPage, type EditorVocab } from "../blocks/editor";
import { EMBED_KINDS, parseEmbedBody, splitBlocks, type EmbedKind } from "../blocks/model";
import { LIST_KINDS } from "../blocks/resolve";
import { PageBody } from "../blocks/PageBody";
import { cleanAlt, imageMarkdown } from "../binary/model";
import { prepareImage, uploadImage } from "../binary/upload";
import type { Page } from "./model";
import { blankTable } from "./table";
import type { Picker } from "./visual";
import { issueKey, type InsertionPoint } from "./format";

const titles: Record<Picker, string> = {
  link: "Web link", file: "File link", list: "Live list", image: "Image", page: "Page link",
  include: "Include a live section", mention: "Mention someone", date: "Date", issue: "Issue reference",
  action: "Action item", table: "Table", outline: "Document outline", properties: "Page properties",
};
type Props = {
  point: InsertionPoint; view: EditorView; page: Page; space?: string;
  vocab?: EditorVocab; onClose: () => void;
};
type Apply = (s: string, block?: boolean) => void;

export function InsertDialog(props: Props) {
  const { point, onClose, view, page, vocab } = props;
  const { kind, selected, source } = point;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(issueKey(point.url ?? "") ?? (kind === "issue" ? selected : ""));
  const [target, setTarget] = useState(kind === "include" ? source?.trim().slice(3, -2) ?? "" : "");
  const [person, setPerson] = useState("");
  const [literal, setLiteral] = useState(false);
  const [alt, setAlt] = useState(source?.match(/^!\[([^\]]*)\]/)?.[1] ?? "");
  const handle = person.trim().replace(/^@/, "");
  const apply: Apply = (text, block) => {
    if (!point.apply(text, block)) {
      setError("That part of the draft changed while this dialog was open. Copy your edits before reopening it.");
      return;
    }
    onClose();
    requestAnimationFrame(() => view.focus());
  };
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const get = (name: string) => String(f.get(name) ?? "").trim();
    const url = get("url");
    switch (kind) {
      case "page": case "include":
        if (!target.trim() || /[\[\]\n]/.test(target)) return setError("Enter a page title or a title followed by #Section.");
        return apply((kind === "include" ? "!" : "") + "[[" + target.trim() + "]]", kind === "include");
      case "link": case "file":
        if (!/^(?:https?:\/\/|mailto:|#|\/(?!\/))[^\s<>\\]+$/i.test(url)) return setError("Use an https:// link, a local path or a section starting with #.");
        return apply("[" + (get("label") || url).replace(/[[\]\\]/g, "\\$&") + "](" + url.replaceAll("(", "%28").replaceAll(")", "%29") + ")");
      case "table": return apply(blankTable(Number(get("cols")), Number(get("rows"))), true);
      case "issue":
        if (literal && point.url) return apply(point.url);
        if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) return setError("Enter an issue key such as FHIR-123.");
        return apply(key);
      case "mention": case "action":
        if ((kind === "mention" || handle) && !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(handle)) return setError("Choose a username or account ID.");
        return kind === "mention" ? apply("@" + handle + " ") : apply("- [ ] " + (handle ? "@" + handle : "Unassigned:") + " " + get("action") + (get("date") ? " by " + get("date") : ""), true);
      case "date": return apply(get("date"));
      case "properties": return apply("## Properties\n\n- " + get("prop") + ": " + get("value"), true);
      case "image": {
        if (!cleanAlt(alt)) return setError("Describe the image for people who cannot see it.");
        if (source && point.url) return apply("![" + cleanAlt(alt) + "](" + point.url + ")");
        const file = f.get("file");
        if (!(file instanceof File) || !file.size) return setError("Choose an image.");
        setBusy(true);
        try {
          const id = await uploadImage(await prepareImage(file), "Composition/" + page.id);
          if (view.dom.isConnected) apply(imageMarkdown(alt, id), true);
        } catch (err) { setError((err as Error).message); }
        finally { setBusy(false); }
      }
    }
  };
  const title = titles[kind];
  const close = () => { if (!busy) onClose(); };
  const footer = (label: string, action?: () => void) => (
    <div className="modal-foot">
      {error && <span role="alert" className="error-text">{error}</span>}
      <div className="grow" />
      <button className="btn" type="button" disabled={busy} onClick={close}>Cancel</button>
      <button className="btn btn-primary" type={action ? "button" : "submit"} onClick={action} disabled={busy}>{busy ? "Uploading…" : label}</button>
    </div>
  );
  const lookup = target.split("#")[0];
  const matches = vocab?.pages.filter((p) => p.title.toLowerCase().includes(lookup.toLowerCase())).slice(0, 60) ?? [];
  const users = vocab?.users.filter((u) => [u.name, u.id, u.login].some((s) => s?.toLowerCase().includes(handle.toLowerCase()))).slice(0, 60) ?? [];
  return <Modal label={title} onClose={close} width={kind === "list" ? 840 : 540} className="wr-dialog">
    <div className="modal-head"><h2>{title}</h2><button className="icon-btn" onClick={close} aria-label="Close"><Icon name="close" /></button></div>
    {kind === "list" ? <LiveList {...props} apply={apply} footer={footer} /> :
     kind === "outline" ? <HeadingLinks view={view} close={close} /> :
     <form onSubmit={submit}>
       <div className="modal-body stack">
         {(kind === "page" || kind === "include") && <>
           <label>Page or section<input className="input" autoFocus required value={target} list="wr-pages" onChange={(e) => setTarget(e.target.value)} placeholder="Page title or Page title#Section" /></label>
           <datalist id="wr-pages">{matches.map((p) => <option key={p.id} value={p.title} />)}</datalist>
           <div className="row gap wrap">{matches.find((p) => p.title === lookup)?.sections.map((s, i) => <button type="button" key={i} className="link-btn" onClick={() => setTarget(lookup + "#" + s)}>#{s}</button>)}</div>
           {kind === "include" && <div className="muted">Readers see the latest published content of the page or section.</div>}
         </>}
         {(kind === "file" || kind === "link") && <>
           <label>Address<input autoFocus required name="url" className="input" placeholder="https://" defaultValue={/^https?:/.test(selected) ? selected : ""} /></label>
           <label>Display text<input name="label" className="input" defaultValue={selected} /></label>
           {kind === "file" && <p className="muted">Use a link to a file readers can access. For a review, link to the exact version.</p>}
         </>}
         {kind === "table" && <>
           <label>Columns<input name="cols" type="number" min={1} max={20} className="input" required defaultValue="3" /></label>
           <label>Rows below the heading<input name="rows" type="number" min={1} max={50} className="input" required defaultValue="2" /></label>
         </>}
         {kind === "image" && <>
           {point.url ? <img className="wr-image-preview" alt={alt} src={point.url} /> : <label>Image file<input className="input" name="file" type="file" accept="image/png,image/jpeg,image/gif,image/webp" required /></label>}
           <label>Image description<input className="input" value={alt} maxLength={120} onChange={(e) => setAlt(e.target.value)} required /></label>
         </>}
         {kind === "issue" && <>
           <label>Issue key<input autoFocus className="input" disabled={literal} value={key} onChange={(e) => setKey(e.target.value.trim().toUpperCase())} placeholder="FHIR-123" /></label>
           <IssuePreview issueKey={key} vocab={vocab} />
           {point.url && <label><input type="checkbox" checked={literal} onChange={(e) => setLiteral(e.target.checked)} /> Keep the original URL instead</label>}
         </>}
         {(kind === "action" || kind === "mention") && <>
           <label>{kind === "action" ? "Owner (leave blank for unassigned)" : "Person"}<input autoFocus className="input" placeholder="Name or login" value={person} required={kind === "mention"} list="wr-users" onChange={(e) => setPerson(e.target.value)} /></label>
           <datalist id="wr-users">{users.map((p) => <option key={p.id} value={p.login ?? p.id}>{p.name}</option>)}</datalist>
           {kind === "action" && <label>Action<input className="input" required name="action" defaultValue={selected} /></label>}
         </>}
         {(kind === "action" || kind === "date") && <label>{kind === "date" ? "Date" : "Due date (optional)"}<input className="input" type="date" name="date" required={kind === "date"} /></label>}
         {kind === "properties" && <>
           <label>Property name<input className="input" name="prop" placeholder="Kickoff" required /></label>
           <label>Value<input className="input" name="value" required /></label>
           <p className="muted">Creates a Properties section. Add more rows as bullets with a name and value.</p>
         </>}
       </div>
       {footer(source ? "Update" : "Insert")}
     </form>}
  </Modal>;
}

function HeadingLinks({ view, close }: { view: EditorView; close: () => void }) {
  const rows: React.ReactNode[] = [];
  syntaxTree(view.state).iterate({ enter(n) {
    if (!/^ATXHeading/.test(n.name)) return;
    const { from, to } = n;
    const text = view.state.sliceDoc(from, to);
    rows.push(<button key={from} className="btn btn-subtle" style={{ paddingLeft: Number(n.name.at(-1)) * 12 }} onClick={() => {
      close();
      view.dispatch({ selection: { anchor: to }, effects: EditorView.scrollIntoView(from, { y: "start" }) });
      requestAnimationFrame(() => view.focus());
    }}>{text.replace(/^#+\s*/, "")}</button>);
  } });
  return <div className="modal-body stack">{rows.length ? rows : "Add a heading to see it here."}</div>;
}

function IssuePreview({ issueKey, vocab }: { issueKey: string; vocab?: EditorVocab }) {
  useRefTick();
  useEffect(() => {
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) return;
    const timer = setTimeout(() => fetchRefIssues([issueKey]).catch(() => {}), 220);
    return () => clearTimeout(timer);
  }, [issueKey]);
  const issue = refIssue(issueKey);
  return issue ? <div><b>{issue.key}</b> · {issue.summary} · {statusLabel(vocab?.trackers.find((t) => t.id === issue.tracker), issue)}</div>
    : issue === null ? <div className="muted">No matching issue here. The key will be plain text.</div> : null;
}

const starter: Record<EmbedKind, string> = {
  issues: "in this space", actions: "in this space\ndone = false", pages: "in this space", people: "in this space",
  forms: "status = active", responses: "status = completed",
};

function LiveList({ point, page, space, vocab, apply, footer }: Props & {
  apply: Apply; footer: (label: string, action: () => void) => React.ReactNode;
}) {
  const original = splitBlocks(point.source ?? "")[0];
  const initial = original?.type === "embed" ? original.embed : undefined;
  const [kind, setKind] = useState<EmbedKind>(initial?.kind ?? "issues");
  const [body, setBody] = useState(initial?.body ?? starter.issues);
  const [preview, setPreview] = useState("");
  const [field, setField] = useState("");
  const [value, setValue] = useState("");
  const def = LIST_KINDS[kind];
  const parsed = parseEmbedBody(body);
  const columns = parsed.show ?? def.defaults;
  const raw = kind === initial?.kind && body === initial.body ? point.source! : "```" + kind + "\n" + body + "\n```";
  const issues = vocab ? checkPage(raw, vocab) : [];
  const toggle = (id: string) => {
    const next = columns.includes(id) ? columns.filter((c) => c !== id) : [...columns, id];
    const line = "show " + next.join(", ");
    setBody(/^ *show\b/im.test(body) ? body.replace(/^ *show\b.*$/im, () => line) : body.trimEnd() + "\n" + line);
  };
  const fields = kind === "issues" ? ["space", "tracker", "status", "assignee", "priority", "type"] :
    def.fields.filter((x) => x.ops.includes("=")).map((x) => x.name);
  const choices = field === "space" ? vocab?.spaces.map((s) => s.key) : field === "tracker" ? vocab?.trackers.map((t) => t.key)
    : field === "status" ? [...new Set(vocab?.trackers.flatMap((t) => t.states.map((s) => s.name)))] : field === "template" ? vocab?.templates.map((t) => t.title) : [];
  return <>
    <div className="modal-body stack">
      <label>Show<select className="input" value={kind} onChange={(e) => {
        const k = e.target.value as EmbedKind;
        if (body !== starter[kind] && !confirm("Replace the current query with the starter for " + k + "?")) return;
        setKind(k); setBody(starter[k]); setField(""); setValue("");
      }}>{EMBED_KINDS.map((k) => <option key={k} value={k}>{LIST_KINDS[k].plural}</option>)}</select></label>
      <div className="row wrap gap-sm">
        <select className="input" aria-label="Filter field" value={field} onChange={(e) => setField(e.target.value)}><option value="">Add a condition…</option>{fields.map((k) => <option key={k}>{k}</option>)}</select>
        {field && <>
          <input className="input" list="wr-values" aria-label="Equals" placeholder="Equals…" value={value} onChange={(e) => setValue(e.target.value)} />
          <datalist id="wr-values">{choices?.map((v) => <option key={v} value={v} />)}</datalist>
          <button type="button" className="btn" disabled={!value.trim()} onClick={() => {
            const clause = field + " = " + (value.trim() === "me" ? "me" : JSON.stringify(value.trim()));
            setBody((field === "space" ? body.replace(/^in this space$/im, "") : body).trim() + "\n" + clause);
            setValue("");
          }}>Add filter</button>
        </>}
      </div>
      <div className="row wrap gap">{def.columns.map((c) => <label key={c.id} title={c.hint}><input type="checkbox" checked={columns.includes(c.id)} disabled={columns.length === 1 && columns[0] === c.id} onChange={() => toggle(c.id)} /> {c.label}</label>)}</div>
      <label>Query and columns<textarea rows={5} className="input mono" value={body} onChange={(e) => setBody(e.target.value)} /></label>
      {issues.map((d, i) => <div key={i} className={d.severity === "error" ? "error-text" : "muted"}>{d.message}</div>)}
      <div><button className="btn btn-sm" type="button" onClick={() => setPreview(raw)}>Preview results</button> <span className="muted small">Live when read · each query line adds a condition</span></div>
      {preview && (preview === raw ? <PageBody markdown={preview} page={page} space={space} interactive={false} /> : <p className="muted">The query changed. Preview again to see updated results.</p>)}
    </div>
    {footer(initial ? "Update list" : "Insert list", () => apply(raw, true))}
  </>;
}
