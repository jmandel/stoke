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
  actions,
  busy = false,
  kind = "",
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  actions?: React.ReactNode;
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
        {actions}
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
  scope,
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
  scope?: "date" | "series";
}) {
  const [mine, setMine] = useState(!scope);
  const [name, setName] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [feed, setFeed] = useState(""),
    [confirm, setConfirm] = useState<Preference>();
  const [manage, setManage] = useState(false);
  const active = personal.views.filter((view) => view.feed);
  const hasPersonal = active.some(
    ({ filter: f }) =>
      f.mine && !f.q && !f.owners?.length && !f.series?.length && !f.ids?.length && !f.hideCancelled
  );
  const defaultName = mine ? "My calendar" : summary.slice(0, 80);
  const save = (issue: boolean) =>
    act({
      version: personal.version,
      action: "save",
      name: name.trim() || defaultName,
      filter: mine ? { mine: true } : filter,
      issue,
    });
  async function act(p: Preference) {
    setBusy(true);
    setError("");
    setConfirm(undefined);
    setFeed("");
    try {
      const result = await change(p);
      if (result.url) {
        setFeed(result.url);
        setManage(false);
      } else if (p.action === "save") {
        setName("");
        notify("Saved calendar view");
      }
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
    <Panel title="Calendar apps" close={close} busy={busy} kind="cal-apps">
      {!feed && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save(true);
          }}
        >
          {scope ? (
            <>
              <h3>{scope === "series" ? "Series feed" : "Single-date feed"}</h3>
              <p>{summary}</p>
              <p className="muted">Subscribe in your calendar app to receive changes and cancellations.</p>
            </>
          ) : (
            <>
              <h3>Connect once with iCal</h3>
              <p className="muted">
                Add a feed to Google Calendar, Outlook or Apple Calendar. Your app checks for changes on its
                own schedule.
              </p>
              <div className="cal-choices">
                <label className="cal-choice">
                  <input
                    type="radio"
                    checked={mine}
                    name="cal-source"
                    onChange={() => {
                      setMine(true);
                      setName("");
                    }}
                  />
                  <span>
                    My calendar<small>Add or remove calls in Stoke and the same feed updates.</small>
                  </span>
                </label>
                {summary !== "My calendar" && (
                  <label className="cal-choice">
                    <input
                      type="radio"
                      checked={!mine}
                      name="cal-source"
                      onChange={() => {
                        setMine(false);
                        setName("");
                      }}
                    />
                    <span>
                      Current view<small>{summary} · All matching dates</small>
                    </span>
                  </label>
                )}
              </div>
            </>
          )}
          {hasPersonal && mine && (
            <p>
              You already have a My calendar feed. Keep using it for changes or create another link for a
              different app.
            </p>
          )}
          <label className="cal-name">
            Feed name (optional)
            <input
              className="input"
              maxLength={80}
              placeholder={defaultName}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <div className="cal-actions">
            <button className="button primary" disabled={busy}>
              <Rss size={15} />
              {hasPersonal && mine ? "Create another link" : "Create feed link"}
            </button>
          </div>
          <small>Public calls only, from 90 days ago onward. Anyone with the link can read this feed.</small>
        </form>
      )}
      {error && (
        <p className="cal-error" role="alert">
          {error}
        </p>
      )}
      {feed && (
        <div className="cal-info" role="status" ref={(el) => el?.scrollIntoView({ block: "nearest" })}>
          <strong>Connect your calendar app</strong>
          <p>
            Open your app or paste this URL into its calendar subscription settings. Copy it now. This link is
            shown only once.
          </p>
          <input
            className="input"
            aria-label="Subscription URL"
            readOnly
            onFocus={(e) => e.currentTarget.select()}
            value={feed}
          />
          <div className="cal-actions">
            <button className="button primary" onClick={() => copyText(feed, "Subscription link copied")}>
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
      {feed && (
        <p>
          Your calendar app will pick up changes automatically. Anyone with this link can read the feed.
          Manage feeds from Calendar apps on the calendar page.
        </p>
      )}
      {!scope && (
        <details className="cal-section" open={manage} onToggle={(e) => setManage(e.currentTarget.open)}>
          <summary>Manage feeds and saved views ({personal.views.length})</summary>
          {!feed && (
            <button className="button" disabled={busy} onClick={() => save(false)}>
              Save selected view without a feed
            </button>
          )}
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
                    s.feed ? "Replace link" : "Create feed link"
                  )}
                  {s.feed && control(s, "revoke", <ShieldOff size={14} />, "Revoke")}
                  {control(s, "delete", <Trash2 size={14} />, "Delete")}
                </div>
              )}
            </div>
          ))}
        </details>
      )}
    </Panel>
  );
}
