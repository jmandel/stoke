import React, { useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../markdown";
import { useStore } from "../store";
import { Avatar, TypeIcon } from "../ui";
import { imageFiles, pasteImages, type ImageTarget } from "../binary/upload";
import { placeholderInsert, replacePlaceholder } from "../binary/model";

/**
 * Markdown textarea with Write / Preview, a small toolbar, and @person / #issue autocomplete.
 * With `imageContext` (what pasted images belong to, e.g. "Task/<id>"), pasting or dropping
 * images uploads them (src/binary/upload.ts) and inserts ![alt](/fhir/Binary/<id>).
 */
export function MarkdownEditor({ value, onChange, onSubmit, onCancel, space, placeholder = "Markdown supported", minRows = 4, autoFocus, id, imageContext }: {
  value: string; onChange: (v: string) => void; onSubmit?: () => void; onCancel?: () => void; space?: string;
  placeholder?: string; minRows?: number; autoFocus?: boolean; id?: string; imageContext?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [tab, setTab] = useState<"write" | "preview">("write");
  const [caret, setCaret] = useState(0);
  const [hi, setHi] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const users = useStore((s) => s.users);
  const data = useStore((s) => s.data);
  const spaceId = useStore((s) => s.spaces.find((p) => p.key === space)?.id);
  // Uploads finish after renders: they edit the latest text, not the text they started from.
  const latest = useRef(value);
  latest.current = value;
  const change = useRef(onChange);
  change.current = onChange;
  const [uploading, setUploading] = useState<string | null>(null);
  const images: ImageTarget = {
    text: () => latest.current,
    insert: (ph) => {
      const ta = ref.current, v = latest.current;
      const [s, e] = ta ? [ta.selectionStart, ta.selectionEnd] : [v.length, v.length];
      const ins = placeholderInsert(v, s, ph);
      latest.current = v.slice(0, s) + ins + v.slice(e);
      change.current(latest.current);
      requestAnimationFrame(() => { ref.current?.setSelectionRange(s + ins.length, s + ins.length); setCaret(s + ins.length); });
    },
    replace: (ph, md) => {
      const r = replacePlaceholder(latest.current, ph, md);
      if (!r) return false;
      latest.current = r.text;
      change.current(r.text);
      return true;
    },
    status: setUploading,
  };
  const takeImages = (e: React.ClipboardEvent | React.DragEvent, dt: DataTransfer, fromClipboard: boolean) => {
    const files = imageContext ? imageFiles(dt) : [];
    if (!files.length) return;
    e.preventDefault();
    pasteImages(files, fromClipboard, imageContext!, images);
  };

  // The trigger being typed just before the caret: "@jos" or "#sia-2" / "#render".
  const trigger = useMemo(() => {
    const m = value.slice(0, caret).match(/(?:^|[\s(])([@#])([\w.-]*)$/);
    return m ? { kind: m[1] as "@" | "#", q: m[2].toLowerCase(), from: caret - m[2].length - 1 } : null;
  }, [value, caret]);

  const items = useMemo(() => {
    if (!trigger || dismissed === trigger.from) return [];
    if (trigger.kind === "@") {
      return [...users.values()]
        .map((u) => ({ u, handle: u.login ?? (/\s/.test(u.name) ? null : u.name) }))
        .filter((x) => x.handle && (x.handle.toLowerCase().includes(trigger.q) || x.u.name.toLowerCase().includes(trigger.q)))
        .sort((a, b) => Number(!a.handle!.toLowerCase().startsWith(trigger.q)) - Number(!b.handle!.toLowerCase().startsWith(trigger.q)) || a.u.name.localeCompare(b.u.name))
        .slice(0, 8)
        .map((x) => ({ insert: `@${x.handle} `, node: <><Avatar id={x.u.id} size={20} title={false} /> <b>@{x.handle}</b> <span className="muted ellipsis">{x.u.name !== x.handle ? x.u.name : ""}</span></> }));
    }
    const issues = Object.values(data).flatMap((d) => [...d.issues.values()]);
    return issues
      .filter((i) => !trigger.q || i.key.toLowerCase().includes(trigger.q) || i.summary.toLowerCase().includes(trigger.q))
      .sort((a, b) => Number(a.space !== spaceId) - Number(b.space !== spaceId) || Number(!a.key.toLowerCase().startsWith(trigger.q)) - Number(!b.key.toLowerCase().startsWith(trigger.q)) || b.updated.localeCompare(a.updated))
      .slice(0, 8)
      .map((i) => ({ insert: `${i.key} `, node: <><TypeIcon type={i.type} tracker={i.tracker} /> <b className="mono">{i.key}</b> <span className="ellipsis">{i.summary}</span></> }));
  }, [trigger, dismissed, users, data, spaceId]);
  useEffect(() => setHi(0), [trigger?.from, trigger?.q]);

  const apply = (next: string, selStart: number, selEnd = selStart) => {
    onChange(next);
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(selStart, selEnd); setCaret(selEnd); });
  };
  const accept = (ix: number) => {
    if (!trigger || !items[ix]) return;
    const ins = items[ix].insert;
    apply(value.slice(0, trigger.from) + ins + value.slice(caret), trigger.from + ins.length);
  };
  // Toolbar: wrap the selection, or prefix the selected lines.
  const wrap = (before: string, after = before, placeholderText = "text") => {
    const ta = ref.current!;
    const [s, e] = [ta.selectionStart, ta.selectionEnd];
    const sel = value.slice(s, e) || placeholderText;
    apply(value.slice(0, s) + before + sel + after + value.slice(e), s + before.length, s + before.length + sel.length);
  };
  const prefix = (p: string | ((n: number) => string)) => {
    const ta = ref.current!;
    const s = value.lastIndexOf("\n", ta.selectionStart - 1) + 1;
    const e = ta.selectionEnd;
    const lines = value.slice(s, e).split("\n").map((l, n) => (typeof p === "function" ? p(n) : p) + l).join("\n");
    apply(value.slice(0, s) + lines + value.slice(e), s + lines.length);
  };
  const TOOLS: [string, string, () => void][] = [
    ["B", "Bold (⌘B)", () => wrap("**")],
    ["I", "Italic (⌘I)", () => wrap("_")],
    ["</>", "Code", () => (value.slice(ref.current!.selectionStart, ref.current!.selectionEnd).includes("\n") ? wrap("```\n", "\n```", "code") : wrap("`"))],
    ["🔗", "Link", () => wrap("[", "](https://)", "link text")],
    ["•", "Bulleted list", () => prefix("- ")],
    ["1.", "Numbered list", () => prefix((n) => `${n + 1}. `)],
    ["☐", "Task list", () => prefix("- [ ] ")],
    ["❝", "Quote", () => prefix("> ")],
    ["#", "Reference an issue", () => wrap("#", "", "")],
    ["@", "Mention someone", () => wrap("@", "", "")],
  ];

  return (
    <div className="md-editor">
      <div className="md-bar">
        <div className="md-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "write"} className={tab === "write" ? "on" : ""} onClick={() => setTab("write")}>Write</button>
          <button type="button" role="tab" aria-selected={tab === "preview"} className={tab === "preview" ? "on" : ""} onClick={() => setTab("preview")}>Preview</button>
        </div>
        {tab === "write" && (
          <div className="md-tools">
            {TOOLS.map(([label, title, run]) => <button key={title} type="button" title={title} aria-label={title} onMouseDown={(e) => e.preventDefault()} onClick={run}>{label}</button>)}
          </div>
        )}
      </div>
      {tab === "write" ? (
        <div className="md-write">
          <textarea ref={ref} id={id} className="input" autoFocus={autoFocus} placeholder={placeholder} value={value}
            rows={Math.min(22, Math.max(minRows, value.split("\n").length + 1))}
            onChange={(e) => { onChange(e.target.value); setCaret(e.target.selectionStart); setDismissed(null); }}
            onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
            onPaste={(e) => takeImages(e, e.clipboardData, true)}
            onDragOver={(e) => { if (imageContext && [...e.dataTransfer.types].includes("Files")) e.preventDefault(); }}
            onDrop={(e) => takeImages(e, e.dataTransfer, false)} // at the caret: a textarea has no drop position for files
            onKeyDown={(e) => {
              if (items.length) {
                if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => (h + 1) % items.length); return; }
                if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => (h - 1 + items.length) % items.length); return; }
                if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); accept(hi); return; }
                if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setDismissed(trigger!.from); return; }
              }
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); onSubmit?.(); }
              else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") { e.preventDefault(); wrap("**"); }
              else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "i") { e.preventDefault(); wrap("_"); }
              else if (e.key === "Escape" && onCancel) { e.stopPropagation(); onCancel(); }
            }} />
          {items.length > 0 && (
            <div className="md-suggest" role="listbox">
              <div className="query-suggest-h">{trigger!.kind === "@" ? "Mention" : "Reference an issue"}<span>↵ or Tab to insert · Esc to dismiss</span></div>
              {items.map((it, ix) => (
                <div key={ix} role="option" aria-selected={ix === hi} className={`md-opt ${ix === hi ? "hi" : ""}`} onMouseEnter={() => setHi(ix)} onMouseDown={(e) => { e.preventDefault(); accept(ix); }}>{it.node}</div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="md-preview">{value.trim() ? <Markdown text={value} space={space} /> : <span className="muted">Nothing to preview</span>}</div>
      )}
      {uploading
        ? <div className="md-help small" role="status">{uploading}</div>
        : <div className="md-help muted small">Markdown: **bold**, _italic_, `code`, lists, tables, task lists · <b>#</b> references an issue · <b>@</b> mentions someone{imageContext ? " · paste or drop images" : ""}</div>}
    </div>
  );
}
