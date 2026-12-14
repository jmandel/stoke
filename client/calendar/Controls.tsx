import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Search,
  X,
  CalendarPlus,
  Copy,
  Rss,
  Trash2,
  ShieldOff,
  RefreshCw,
} from "lucide-react";
import type { Filter, Owner, Personal, Preference, Saved } from "../../src/calendar/types";
import { notify, useChrome } from "../workspace";

export function Panel({
  title,
  close,
  children,
  footer,
  busy = false,
  kind = "",
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  busy?: boolean;
  kind?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const notice = useChrome((s) => s.notice);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      className={"cal-panel " + kind}
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      onClick={(e) => {
        if (e.target === ref.current && !busy) close();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button aria-label="Close" className="icon-button" onClick={close} disabled={busy}>
          <X size={19} />
        </button>
      </header>
      <div className="cal-body">{children}</div>
      {footer && <footer>{footer}</footer>}
      {notice && (
        <div className="toast" role="status">
          {notice.message}
        </div>
      )}
    </dialog>
  );
}
export function MultiSelect({
  label,
  options,
  selected,
  onChange,
  placeholder,
}: {
  label: string;
  options: Owner[];
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
}) {
  const [open, setOpen] = useState(false),
    [q, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    setQuery("");
  }
  useEffect(() => {
    if (!open) return;
    function outside(e: Event) {
      if (!ref.current?.contains(e.target as Node)) close();
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const matches = options.filter((o) =>
    (o.name + " " + (o.space || "")).toLowerCase().includes(q.toLowerCase())
  );
  return (
    <div
      className="cal-multiselect"
      ref={ref}
      onBlur={(e) => {
        if (e.relatedTarget && !ref.current?.contains(e.relatedTarget)) close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          close();
          trigger.current?.focus();
        }
        if (["ArrowDown", "ArrowUp"].includes(e.key) && open) {
          const list = [...ref.current!.querySelectorAll<HTMLElement>("input, button:not(:disabled)")].slice(
            1
          );
          const index = list.indexOf(e.target as HTMLElement);
          e.preventDefault();
          list[(index + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
        }
      }}
    >
      <button
        type="button"
        className="button"
        data-active={!!selected.length}
        aria-label={label}
        aria-expanded={open}
        ref={trigger}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span>
          {selected.length === 0
            ? label
            : selected.length === 1
            ? options.find((o) => o.id === selected[0])?.name || label
            : label + " · " + selected.length}
        </span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="cal-options">
          <label className="find-field">
            <Search size={15} />
            <input
              autoFocus
              type="search"
              placeholder={placeholder}
              aria-label={placeholder}
              value={q}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  ref.current?.querySelector<HTMLButtonElement>(".cal-options-list button")?.click();
                }
              }}
            />
          </label>
          <div className="cal-options-list">
            {matches.map((o) => {
              const checked = selected.includes(o.id);
              return (
                <button
                  key={o.id}
                  type="button"
                  disabled={!checked && selected.length >= 100}
                  aria-pressed={checked}
                  onClick={() =>
                    onChange(checked ? selected.filter((id) => id !== o.id) : [...selected, o.id])
                  }
                >
                  <span>{o.name}</span>
                  {checked && <Check size={15} />}
                </button>
              );
            })}
            {!matches.length && <small>No matches</small>}
          </div>
          <div className="cal-actions">
            <button type="button" className="button quiet" onClick={() => onChange([])}>
              Clear
            </button>
            <button
              type="button"
              className="button small"
              onClick={() => {
                close();
                trigger.current?.focus();
              }}
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
export async function copyText(value: string, message: string) {
  try {
    await navigator.clipboard.writeText(value);
    notify(message);
  } catch {
    notify("Clipboard unavailable. Select and copy the address manually.", "error");
  }
}
export type Amend = (p: Preference) => Promise<{ personal: Personal; url?: string }>;
export function Subscriptions({
  personal,
  filter,
  open,
  close,
  change,
  summary,
}: {
  personal: Personal;
  filter: Filter;
  open: (s: Saved) => void;
  close: () => void;
  change: Amend;
  summary: string;
}) {
  const [name, setName] = useState(summary.slice(0, 80)),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [feed, setFeed] = useState(""),
    [confirm, setConfirm] = useState<Preference>();
  async function act(p: Preference) {
    setBusy(true);
    setError("");
    setConfirm(undefined);
    setFeed("");
    try {
      const result = await change(p);
      if (result.url) setFeed(result.url);
      else if (p.action === "save") setName("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  function control(s: Saved, action: "issue" | "revoke" | "delete", icon: React.ReactNode, text: string) {
    const p = { version: personal.version, action, id: s.id };
    return (
      <button
        type="button"
        className="button quiet small"
        disabled={busy}
        onClick={() => (action === "issue" && !s.feed ? act(p) : setConfirm(p))}
      >
        {icon}
        {text}
      </button>
    );
  }
  return (
    <Panel title="Saved views & subscriptions" close={close} busy={busy} kind="cal-tall">
      <h3>Save these filters</h3>
      <p className="muted">{summary} · Rolls forward automatically</p>
      <form
        className="cal-save"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) act({ action: "save", version: personal.version, name: name.trim(), filter });
        }}
      >
        <input
          className="input"
          required
          maxLength={80}
          placeholder="Name this view"
          aria-label="View name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button disabled={busy || !name.trim()} className="button primary">
          Save view
        </button>
      </form>
      <p className="muted">
        Save a view, then subscribe from your calendar app. Feeds include public events from the past 90 days
        onward. Revoke a link to stop future updates. Your app controls how often changes appear.
      </p>
      {error && (
        <p className="cal-error" role="alert">
          {error}
        </p>
      )}
      {feed && (
        <div className="cal-info" role="status" ref={(el) => el?.scrollIntoView({ block: "nearest" })}>
          <strong>Subscription ready</strong>
          <p>Anyone with this link can read the feed. Copy it now. It will only be shown once.</p>
          <input
            className="input"
            aria-label="Subscription URL"
            readOnly
            onFocus={(e) => e.currentTarget.select()}
            value={feed}
          />
          <div className="cal-actions">
            <button className="button" onClick={() => copyText(feed, "Subscription link copied")}>
              <Copy size={14} />
              Copy URL
            </button>
            <a className="button" href={feed.replace(/^https?:/, "webcal:")}>
              <CalendarPlus size={14} />
              Open calendar app
            </a>
          </div>
        </div>
      )}
      <h3>Your views</h3>
      {!personal.views.length && <p className="muted">No saved views yet.</p>}
      {personal.views.map((s) => (
        <div className="cal-saved" key={s.id}>
          <button className="cal-text" onClick={() => open(s)}>
            {s.name}
          </button>
          {s.feed && (
            <small>
              <Rss size={12} /> Feed active
            </small>
          )}
          {confirm && "id" in confirm && confirm.id === s.id ? (
            <div className="cal-actions">
              <p>
                {confirm.action === "delete"
                  ? "Delete the view and stop any feed?"
                  : confirm.action === "revoke"
                  ? "Stop this feed?"
                  : "Replace the subscription link?"}{" "}
                The old URL will stop working.
              </p>
              <button className="button" onClick={() => setConfirm(undefined)}>
                Keep
              </button>
              <button className="button primary" onClick={() => act(confirm)}>
                Confirm
              </button>
            </div>
          ) : (
            <div className="cal-actions">
              {control(
                s,
                "issue",
                s.feed ? <RefreshCw size={14} /> : <Rss size={14} />,
                s.feed ? "Replace link" : "Subscribe"
              )}
              {s.feed && control(s, "revoke", <ShieldOff size={14} />, "Revoke")}
              {control(s, "delete", <Trash2 size={14} />, "Delete")}
            </div>
          )}
        </div>
      ))}
    </Panel>
  );
}
