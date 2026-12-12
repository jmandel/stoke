import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FIELDS, suggest, type SuggestKind, type Vocab } from "../querySuggest";
import { spaceScope, useStore } from "../store";

const KEYWORDS = new Set(["AND", "OR", "NOT", "IN", "IS", "EMPTY", "NULL", "ORDER", "BY", "ASC", "DESC"]);
const FIELD_SET = new Set(FIELDS.map((f) => f.name));

/** Token spans for the highlight layer underneath the textarea. */
function highlight(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /("[^"]*"?|'[^']*'?)|(!=|>=|<=|=|~|>|<)|([(),])|([^\s(),=!~<>"']+(?:\(\))?)|(\s+)/g;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    const [t, str, op, punct, word] = m;
    const cls = str ? "hl-str" : op ? "hl-op" : punct ? "hl-punct" : word ? (KEYWORDS.has(word.toUpperCase()) ? "hl-kw" : FIELD_SET.has(word.toLowerCase()) ? "hl-field" : word.endsWith("()") ? "hl-fn" : "hl-val") : "";
    out.push(cls ? <span key={k++} className={cls}>{t}</span> : t);
  }
  return out;
}

const KIND_LABEL: Record<SuggestKind, string> = { field: "Field", operator: "Op", value: "Value", keyword: "Keyword", function: "Fn" };

export function QueryEditor({ value, onChange, onSubmit, invalid }: { value: string; onChange: (v: string) => void; onSubmit: () => void; invalid: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const hlRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(value.length);
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const spaces = useStore((s) => s.spaces);
  const trackers = useStore((s) => s.trackers);
  const users = useStore((s) => s.users);
  const data = useStore((s) => s.data);

  // Spaces named in the query scope label / epic suggestions (by Group id).
  const scope = useMemo(() => {
    const m = value.match(/space\s*(?:=|in)\s*\(?([^)]*?)(?:\)|\s+(?:AND|OR|ORDER)\b|$)/i);
    const named = m ? m[1].split(/[\s,"']+/).map((x) => spaces.find((p) => p.key.toUpperCase() === x.toUpperCase())?.id).filter((x): x is string => Boolean(x)) : [];
    return named.length ? named : spaces.map((p) => p.id);
  }, [value, spaces]);
  const vocab: Vocab = useMemo(() => {
    const issues = scope.flatMap((id) => [...(data[spaceScope(id)]?.issues.values() ?? [])]);
    return {
      spaces: spaces.map((p) => ({ key: p.key, name: p.name })),
      trackers,
      users: [...users.values()].map((u) => ({ login: u.login ?? u.id, name: u.name })).sort((a, b) => a.name.localeCompare(b.name)),
      labels: [...new Set(issues.flatMap((i) => i.labels))].sort(),
      epics: issues.filter((i) => i.type === "epic").map((i) => ({ key: i.key, summary: i.summary })),
    };
  }, [spaces, trackers, users, data, scope]);

  const sugg = useMemo(() => suggest(value, cursor, vocab), [value, cursor, vocab]);
  useEffect(() => setHi(0), [sugg.from, sugg.context, value]);
  useLayoutEffect(() => {
    // Keep the highlight layer the same height as the textarea content.
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight + 4}px`;
  }, [value]);

  const accept = (ix: number) => {
    const item = sugg.items[ix];
    if (!item) return;
    const before = value.slice(0, sugg.from);
    const after = value.slice(sugg.to).replace(/^\s+/, "");
    const glue = before && !/[\s(]$/.test(before) && item.insert !== "," && item.insert !== ")" ? " " : "";
    const tail = item.insert.endsWith("(") ? "" : " ";
    const insert = glue + item.insert + tail;
    const next = before + insert + after;
    // Put the caret inside quotes for free text, otherwise after the inserted token.
    const caret = item.insert === '""' ? before.length + glue.length + 1 : before.length + insert.length;
    onChange(next);
    setCursor(caret);
    setOpen(true);
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(caret, caret); });
  };

  const show = open && sugg.items.length > 0;
  return (
    <div className={`query-editor ${invalid ? "invalid" : ""}`}>
      <div className="query-input-wrap">
        <div className="query-hl" ref={hlRef} aria-hidden>{highlight(value)}{"​"}</div>
        <textarea ref={ref} value={value} spellCheck={false} rows={1} aria-label="Query" aria-autocomplete="list" aria-expanded={show}
          placeholder='tracker = FHIR AND done = false ORDER BY priority'
          onChange={(e) => { onChange(e.target.value); setCursor(e.target.selectionStart); setOpen(true); }}
          onSelect={(e) => setCursor((e.target as HTMLTextAreaElement).selectionStart)}
          onClick={() => setOpen(true)}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 120)}
          onScroll={(e) => { if (hlRef.current) hlRef.current.scrollTop = (e.target as HTMLElement).scrollTop; }}
          onKeyDown={(e) => {
            if (e.key === " " && e.ctrlKey) { e.preventDefault(); setOpen(true); return; }
            if (show && e.key === "ArrowDown") { e.preventDefault(); setHi((h) => (h + 1) % sugg.items.length); return; }
            if (show && e.key === "ArrowUp") { e.preventDefault(); setHi((h) => (h - 1 + sugg.items.length) % sugg.items.length); return; }
            if (show && e.key === "Tab") { e.preventDefault(); accept(hi); return; }
            if (e.key === "Escape" && show) { e.preventDefault(); e.stopPropagation(); setOpen(false); return; }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              // Enter picks a suggestion only once the user has started typing one; otherwise it runs the search.
              const typing = invalid && sugg.to > sugg.from;
              if (show && typing && sugg.items[hi]) accept(hi);
              else { setOpen(false); onSubmit(); }
            }
          }} />
      </div>
      {show && (
        <div className="query-suggest" role="listbox">
          <div className="query-suggest-h">{sugg.context ? `Suggestions · ${sugg.context}` : "Suggestions"}<span>Tab to insert · ↵ to search</span></div>
          {sugg.items.map((it, ix) => (
            <div key={it.label + ix} role="option" aria-selected={ix === hi} className={`query-opt ${ix === hi ? "hi" : ""}`}
              onMouseEnter={() => setHi(ix)} onMouseDown={(e) => { e.preventDefault(); accept(ix); }}>
              <span className={`kind kind-${it.kind}`}>{KIND_LABEL[it.kind]}</span>
              <span className="mono">{it.label}</span>
              {it.hint && <span className="muted small ellipsis">{it.hint}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
