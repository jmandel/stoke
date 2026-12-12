import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PRIORITIES, stateOf, statusLabel, typeName, type Issue, type Priority } from "./model";
import { trackerById, useStore } from "./store";
import { Link } from "./router";

// ---------- icons ----------
// By type code: Stoke's types and the HL7 Jira ones; any other code gets the plain square with its initial.
const TYPE_STYLE: Record<string, { bg: string; path: string }> = {
  epic: { bg: "#8F7EE7", path: "M9.5 2 4 9h3.5L6.5 14 12 7H8.5z" },
  story: { bg: "#63BA3C", path: "M5 3h6v10l-3-2.2L5 13z" },
  task: { bg: "#4BADE8", path: "M4.5 8.2 7 10.6l4.6-5.2" },
  bug: { bg: "#E5493A", path: "M8 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" },
  improvement: { bg: "#63BA3C", path: "M8 3.5 12 8H9.5v4.5h-3V8H4z" },
  subtask: { bg: "#4BADE8", path: "M4.5 4.5h4v4h-4zM7.5 7.5h4v4h-4z" },
  // A decision: a flowchart diamond (dark orange, told apart from the other types by lightness and shape too).
  decision: { bg: "#A54800", path: "M8 2.6 13.4 8 8 13.4 2.6 8zM8 5.4 5.4 8 8 10.6 10.6 8z" },
  // A form request: a clipboard (dark, so it is told apart from the light-blue task by lightness too).
  "fill-form": { bg: "#5E4DB2", path: "M6 2.5h4v1.5H6zM4.5 3.5h1v1h5v-1h1v10h-7zM6 7h4v1H6zm0 2.5h4v1H6z" },
  // HL7 Jira: a change request (an up arrow, like improvement but darker), a technical correction
  // (a pencil), a question (a dot under a hook), a comment (a speech bubble).
  "change-request": { bg: "#216E4E", path: "M8 3.5 12 8H9.5v4.5h-3V8H4z" },
  "technical-correction": { bg: "#0C66E4", path: "M10.5 3 13 5.5 6.5 12H4v-2.5z" },
  question: { bg: "#7F5F01", path: "M6 5.5a2 2 0 1 1 3 1.7c-.6.4-1 .8-1 1.5V9.5h0M8 11.5v1" },
  comment: { bg: "#626F86", path: "M3.5 4h9v6h-5l-2.5 2v-2h-1.5z" },
};
export function TypeIcon({ type, tracker, size = 16 }: { type: string; tracker?: string; size?: number }) {
  const name = useStore((s) => typeName(trackerById(tracker, s), type));
  const s = TYPE_STYLE[type];
  const stroke = type === "task" || type === "subtask" || type === "question";
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" className="type-icon" role="img" aria-label={name}>
      <title>{name}</title>
      <rect width="16" height="16" rx="3" fill={s?.bg ?? "#44546F"} />
      {s ? <path d={s.path} fillRule="evenodd" fill={stroke ? "none" : "#fff"} stroke={stroke ? "#fff" : "none"} strokeWidth={stroke ? 1.8 : 0} strokeLinecap="round" strokeLinejoin="round" />
        : <text x="8" y="11.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#fff">{(name[0] ?? "?").toUpperCase()}</text>}
    </svg>
  );
}

const PRIO_STYLE: Record<Priority, { color: string; arrows: number; up: boolean }> = {
  stat: { color: "#C9372C", arrows: 2, up: true },
  asap: { color: "#E2483D", arrows: 1, up: true },
  urgent: { color: "#E2B203", arrows: 0, up: true },
  routine: { color: "#0C66E4", arrows: 1, up: false },
};
export function PriorityIcon({ p, size = 16 }: { p: Priority; size?: number }) {
  const s = PRIO_STYLE[p] ?? PRIO_STYLE.urgent;
  const name = PRIORITIES.find((x) => x.id === p)?.name;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" role="img" aria-label={`${name} priority`}>
      <title>{name} priority</title>
      {s.arrows === 0 ? (
        <path d="M3 6h10M3 10h10" stroke={s.color} strokeWidth="2" strokeLinecap="round" />
      ) : (
        Array.from({ length: s.arrows }).map((_, k) => (
          <path key={k} d={s.up ? `M3.5 ${10 - k * 4 + (s.arrows === 1 ? 1.5 : 1)}l4.5-4 4.5 4` : `M3.5 ${5.5 + k * 4}l4.5 4 4.5-4`} fill="none" stroke={s.color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        ))
      )}
    </svg>
  );
}

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  const paths: Record<string, string> = {
    board: "M2 3h3.5v10H2zM6.25 3h3.5v6h-3.5zM10.5 3H14v8h-3.5z",
    backlog: "M2 3.5h12M2 8h12M2 12.5h8",
    list: "M5 3.5h9M5 8h9M5 12.5h9M2 3.5h.01M2 8h.01M2 12.5h.01",
    chart: "M2.5 13.5h11M4 11V8M7 11V4.5M10 11V6.5M13 11V9",
    // The two marks: FHIR (a cube: the resource underneath) and agent (a robot's head).
    fhir: "M8 1.5 14 5v6l-6 3.5L2 11V5zM8 8v6.5M8 8l6-3M8 8 2 5",
    agent: "M4.5 5.5h7A1.5 1.5 0 0 1 13 7v4.5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 11.5V7a1.5 1.5 0 0 1 1.5-1.5zM8 5.5V2.5M6 9.25h.01M10 9.25h.01",
    search: "M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.5 10.5 14 14",
    plus: "M8 3v10M3 8h10",
    close: "M4 4l8 8M12 4l-8 8",
    chevron: "M4 6l4 4 4-4",
    right: "M6 4l4 4-4 4",
    left: "M10 4 6 8l4 4",
    link: "M6.5 9.5l3-3M5 8l-1.5 1.5a2.1 2.1 0 0 0 3 3L8 11M11 8l1.5-1.5a2.1 2.1 0 0 0-3-3L8 5",
    external: "M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v3.5h-9v-9H6",
    trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9",
    settings: "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4",
    inbox: "M2 9h3.5l1 2h3l1-2H14M2 9l2-5.5h8L14 9v4.5H2z",
    form: "M4 2h8v12H4zM6 5h4M6 8h4M6 11h2",
    page: "M4 1.5h5.5L12 4v10.5H4zM9.5 1.5V4H12",
    workflow: "M2.5 3.5h4v3h-4zM9.5 9.5h4v3h-4zM4.5 6.5v4.5h5",
    home: "M2.5 7.5 8 3l5.5 4.5V13h-3.5V9.5h-4V13H2.5z",
    filter: "M2.5 3.5h11L9.5 8.5v4l-3 1.5v-5.5z",
    clock: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.5V8l2.5 1.5",
    comment: "M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z",
    keyboard: "M1.5 4h13v8h-13zM4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M4.5 9.5h7",
    copy: "M5.5 5.5h7v8h-7zM3.5 10.5v-8h7",
    edit: "M10.5 2.5l3 3-8 8H2.5v-3z",
    sprint: "M13 8a5 5 0 1 1-1.5-3.5M13.5 2.5v3h-3",
    user: "M8 8a2.75 2.75 0 1 0 0-5.5A2.75 2.75 0 0 0 8 8zM2.5 14c.5-3 2.7-4.5 5.5-4.5s5 1.5 5.5 4.5",
    menu: "M2.5 4h11M2.5 8h11M2.5 12h11",
    dots: "M3.5 8h.01M8 8h.01M12.5 8h.01",
    live: "M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM4.5 4.5a5 5 0 0 0 0 7M11.5 4.5a5 5 0 0 1 0 7",
  };
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={name === "dots" ? 2.6 : 1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="icon">
      <path d={paths[name] ?? ""} />
    </svg>
  );
}

// ---------- avatar ----------
/** Avatar colours: mid-dark hues that keep white initials readable (4.5:1) on light and dark pages. */
export const AV_COLORS = ["#1a63bf", "#5a49ad", "#1d7a50", "#a8361f", "#7d5a00", "#0f7490", "#9a4a12", "#a3366f"];
export function Avatar({ id, size = 24, title }: { id?: string; size?: number; title?: boolean }) {
  const user = useStore((s) => (id ? s.users.get(id) : undefined));
  const [broken, setBroken] = useState(false);
  if (!id || !user) {
    return (
      <span className="avatar avatar-empty" style={{ width: size, height: size }} title="Unassigned">
        <Icon name="user" size={size * 0.62} />
      </span>
    );
  }
  const initials = user.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const color = AV_COLORS[[...user.id].reduce((a, c) => a + c.charCodeAt(0), 0) % AV_COLORS.length];
  return (
    <span className="avatar" style={{ width: size, height: size, background: color, fontSize: size * 0.4 }} title={title === false ? undefined : user.name}>
      {user.avatar && !broken ? <img src={user.avatar} alt="" loading="lazy" onError={() => setBroken(true)} /> : initials}
    </span>
  );
}
/** A person's page (src/views/PersonPage.tsx). */
export const personUrl = (id: string) => `/people/${encodeURIComponent(id)}`;
/** A person's name; `link` makes it a link to their page (not inside another link or button). */
export function UserName({ id, link = false }: { id?: string; link?: boolean }) {
  const user = useStore((s) => (id ? s.users.get(id) : undefined));
  const name = user?.name ?? (id ? id : "Unassigned");
  if (!link || !id) return <>{user?.name ?? "Unassigned"}</>;
  return <Link to={personUrl(id)} className="person-link" onClick={() => {}}>{name}</Link>;
}

// ---------- lozenges ----------
/** The status in its tracker's words, coloured by category; a done issue that was cancelled (Won't do, Duplicate…) is grey. */
export function StatusLozenge({ issue }: { issue: Pick<Issue, "tracker" | "status" | "done" | "resolution"> }) {
  const tr = useStore((s) => trackerById(issue.tracker, s));
  const st = stateOf(tr, issue.status);
  const label = statusLabel(tr, issue);
  const cancelled = issue.done && tr?.resolutions.find((r) => r.code === issue.resolution)?.taskStatus === "cancelled";
  const res = issue.resolution ? tr?.resolutions.find((r) => r.code === issue.resolution)?.name : undefined;
  return <span className={`lozenge lozenge-${cancelled ? "cancelled" : st?.category ?? "new"}`} title={res && res !== label ? `${label} · ${res}` : undefined}>{label}</span>;
}
export function Label({ name, onRemove }: { name: string; onRemove?: () => void }) {
  return (
    <span className="label-chip">
      {name}
      {onRemove && <button className="chip-x" onClick={onRemove} aria-label={`Remove ${name}`}>×</button>}
    </span>
  );
}

// ---------- markdown ----------
export { Markdown } from "./markdown";

// ---------- popover / select ----------
export function Popover({ anchor, onClose, children, width = 260, align = "left" }: { anchor: HTMLElement | null; onClose: () => void; children: React.ReactNode; width?: number; align?: "left" | "right" }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxH: number } | null>(null);
  useLayoutEffect(() => {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom - 12;
    const below = spaceBelow > 240 || spaceBelow > r.top;
    let left = align === "right" ? r.right - width : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    setPos(below ? { top: r.bottom + 4, left, maxH: spaceBelow } : { top: Math.max(8, r.top - 4 - Math.min(400, r.top - 12)), left, maxH: Math.min(400, r.top - 12) });
  }, [anchor, width, align]);
  // If focus was inside the popover when it closes, hand it back to the button that opened it.
  useLayoutEffect(() => () => { if (ref.current?.contains(document.activeElement)) anchor?.focus(); }, [anchor]);
  useEffect(() => {
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node) && !anchor?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key, true); };
  }, [anchor, onClose]);
  if (!pos) return null;
  return createPortal(
    <div ref={ref} className="popover" style={{ top: pos.top, left: pos.left, width, maxHeight: Math.min(420, pos.maxH) }}>
      {children}
    </div>,
    document.body,
  );
}

export interface Option<T> { value: T; label: string; icon?: React.ReactNode; hint?: string }
export function SelectMenu<T>({ options, value, onPick, onClose, anchor, search = true, multi = false, placeholder = "Search…", onCreate, width }: {
  options: Option<T>[]; value?: T | T[]; onPick: (v: T) => void; onClose: () => void; anchor: HTMLElement | null;
  search?: boolean; multi?: boolean; placeholder?: string; onCreate?: (text: string) => void; width?: number;
}) {
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const filtered = options.filter((o) => !q || o.label.toLowerCase().includes(q.toLowerCase()) || o.hint?.toLowerCase().includes(q.toLowerCase()));
  const canCreate = onCreate && q.trim() && !options.some((o) => o.label.toLowerCase() === q.trim().toLowerCase());
  const total = filtered.length + (canCreate ? 1 : 0);
  const selected = (v: T) => (Array.isArray(value) ? value.includes(v) : value === v);
  const pick = (ix: number) => {
    if (ix < filtered.length) { onPick(filtered[ix].value); if (!multi) onClose(); }
    else if (canCreate) { onCreate!(q.trim()); setQ(""); if (!multi) onClose(); }
  };
  useEffect(() => setHi(0), [q]);
  useEffect(() => { listRef.current?.querySelector(".opt.hi")?.scrollIntoView({ block: "nearest" }); }, [hi]);
  return (
    <Popover anchor={anchor} onClose={onClose} width={width}>
      {search && (
        <input autoFocus className="pop-search" placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(total - 1, h + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
            else if (e.key === "Enter") { e.preventDefault(); pick(hi); }
          }} />
      )}
      <div className="pop-list" ref={listRef} role="listbox">
        {filtered.map((o, ix) => (
          <div key={String(o.value) + ix} role="option" aria-selected={selected(o.value)} className={`opt ${ix === hi ? "hi" : ""} ${selected(o.value) ? "sel" : ""}`} onMouseEnter={() => setHi(ix)} onMouseDown={(e) => { e.preventDefault(); pick(ix); }}>
            {multi && <span className={`check ${selected(o.value) ? "on" : ""}`}>{selected(o.value) ? "✓" : ""}</span>}
            {o.icon}
            <span className="opt-label">{o.label}</span>
            {o.hint && <span className="opt-hint">{o.hint}</span>}
          </div>
        ))}
        {canCreate && (
          <div className={`opt ${hi === filtered.length ? "hi" : ""}`} onMouseDown={(e) => { e.preventDefault(); pick(filtered.length); }}>
            <Icon name="plus" /> <span className="opt-label">Create “{q.trim()}”</span>
          </div>
        )}
        {!total && <div className="opt-empty">No matches</div>}
      </div>
    </Popover>
  );
}

/** A button that opens a SelectMenu. */
export function Picker<T>({ children, className = "", title, ...menu }: Omit<Parameters<typeof SelectMenu<T>>[0], "anchor" | "onClose"> & { children: React.ReactNode; className?: string; title?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref} type="button" className={`picker ${className} ${open ? "open" : ""}`} title={title} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>
        {children}
      </button>
      {open && <SelectMenu {...menu} anchor={ref.current} onClose={() => setOpen(false)} />}
    </>
  );
}

export function useUserOptions(): Option<string | undefined>[] {
  const users = useStore((s) => s.users);
  return useMemo(() => [
    { value: undefined, label: "Unassigned", icon: <Avatar size={20} /> },
    ...[...users.values()].sort((a, b) => a.name.localeCompare(b.name)).map((u) => ({ value: u.id as string | undefined, label: u.name, hint: u.login && u.login !== u.name ? `@${u.login}` : undefined, icon: <Avatar id={u.id} size={20} title={false} /> })),
  ], [users]);
}

// ---------- modal ----------
// Open dialogs, bottom to top. Only the topmost one reacts to Escape and keeps focus;
// the app and every dialog below it are made inert.
const modalStack: HTMLElement[] = [];
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
function syncInert() {
  // Toasts stay live: their actions ("View") must work while a dialog is open.
  document.querySelectorAll<HTMLElement>("#root > .app > :not(.toasts)").forEach((el) => { el.inert = modalStack.length > 0; });
  modalStack.forEach((el, ix) => { el.inert = ix < modalStack.length - 1; });
}

export function Modal({ onClose, children, width = 720, className = "", label, drawer = false }: { onClose: () => void; children: React.ReactNode; width?: number; className?: string; label: string; drawer?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const el = ref.current!;
    const opener = document.activeElement as HTMLElement | null;
    modalStack.push(el);
    syncInert();
    // Let autoFocus inside the dialog win; otherwise focus the first control, or the dialog itself.
    if (!el.contains(document.activeElement)) (el.querySelector<HTMLElement>("[autofocus]") ?? el.querySelector<HTMLElement>(FOCUSABLE) ?? el).focus();
    const key = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== el || document.querySelector(".popover")) return;
      if (e.key === "Escape") { e.preventDefault(); close.current(); return; }
      if (e.key !== "Tab") return;
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null || x === document.activeElement);
      if (!items.length) { e.preventDefault(); el.focus(); return; }
      const first = items[0], last = items[items.length - 1];
      const inside = el.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first || document.activeElement === el)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = prev;
      modalStack.splice(modalStack.indexOf(el), 1);
      syncInert();
      // Back to whatever opened the dialog (a card, a button), if it is still on the page.
      if (!modalStack.length || modalStack[modalStack.length - 1].contains(opener)) {
        requestAnimationFrame(() => { if (opener?.isConnected && !(document.activeElement && document.activeElement !== document.body)) opener.focus(); });
      }
    };
  }, []);
  return createPortal(
    <div className={`modal-backdrop ${drawer ? "drawer-backdrop" : ""}`} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} tabIndex={-1} className={`modal ${drawer ? "drawer" : ""} ${className}`} style={drawer ? undefined : { maxWidth: width }} role="dialog" aria-modal="true" aria-label={label}>{children}</div>
    </div>,
    document.body,
  );
}

// ---------- inline editable text ----------
export function InlineText({ value, onSave, className = "", multiline = false, placeholder = "" }: { value: string; onSave: (v: string) => void; className?: string; multiline?: boolean; placeholder?: string }) {
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState(value);
  useEffect(() => { if (!editing) setV(value); }, [value, editing]);
  const commit = () => { setEditing(false); if (v.trim() && v !== value) onSave(v.trim()); else setV(value); };
  if (!editing) return <div className={`inline-text ${className}`} tabIndex={0} onClick={() => setEditing(true)} onKeyDown={(e) => e.key === "Enter" && setEditing(true)}>{value || <span className="muted">{placeholder}</span>}</div>;
  const props = {
    autoFocus: true, value: v, className: `inline-input ${className}`,
    onChange: (e: any) => setV(e.target.value), onBlur: commit,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setV(value); setEditing(false); }
      if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); }
    },
  };
  return multiline ? <textarea {...props} rows={2} /> : <input {...props} />;
}

export function timeAgo(iso?: string) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
/** A FHIR date or dateTime as a Date. Date-only values are calendar days, so they are read as local midnight, not UTC. */
export const parseDate = (iso: string) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00:00` : iso);
export const fmtDate = (iso?: string) => (iso ? parseDate(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "");

export function Spinner() { return <div className="spinner" aria-label="Loading" />; }

/**
 * The inline pager under a short list (page blocks, compact issue lists): "Show 10 more · 37 more",
 * and "Show fewer" once opened past the first page. `rest`: rows not shown yet (undefined: unknown,
 * more exist); `plus`: there are more than `rest` (the list was cut).
 */
export function MoreRows({ step, rest, plus, busy, onMore, onFewer }: { step: number; rest?: number; plus?: boolean; busy?: boolean; onMore?: () => void; onFewer?: () => void }) {
  const more = onMore && (rest == null || rest > 0);
  if (!more && !onFewer) return null;
  return (
    <div className="more-rows small">
      {more && <button className="link-btn" disabled={busy} onClick={onMore}>Show {rest == null ? step : Math.min(step, rest)} more</button>}
      {more && rest != null && <span className="muted">· {rest.toLocaleString()}{plus ? "+" : ""} more</span>}
      {onFewer && <button className="link-btn" onClick={onFewer}>Show fewer</button>}
    </div>
  );
}
