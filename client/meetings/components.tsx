// Shared editorial UI primitives for Stoke Meetings (/meetings).
// Strictly zero external image hotlinks and zero raw dangerouslySetInnerHTML.

import React, { useEffect, useRef, useState } from "react";
import {
  BarChart3,
  Check,
  CheckCircle2,
  ChevronDown,
  FileText,
  Film,
  Map as MapIcon,
  MessageSquare,
  Plus,
  Presentation,
  Search,
  SlidersHorizontal,
  ThumbsUp,
} from "lucide-react";
import { Link } from "../workspace";
import { scopedWorkspace } from "../api";
import { downloadBinary } from "../scopedMedia";
import { LazyMarkdown } from "./LazyMarkdown";
import { actingAsId, workspaceFetch } from "../../src/fhir";
import { isImageType } from "../../src/binary/model";
import type { MeetingCommunication, MeetingPoll } from "../../src/meetings/model";
import {
  buildThreads,
  classifyVideoProvider,
  communityAuthorLabel,
  formatBytes,
  friendlyContentType,
  normalizeProse,
  safeHexColor,
  trackHue,
  TRACK_FACET_LABELS,
  type TrackFacet,
  type TrackOption,
  formatTimestamp,
  isLocalBinaryUrl,
  isSafeExternalUrl,
  materialDownloadName,
  monogramHue,
  personUrl,
  rosterInitials,
  videoProviderLabel,
  type ClientMaterial,
} from "./helpers";

/**
 * Renders an image strictly from a local `/fhir/Binary/<id>` URL.
 * Supports scoped workspaces (attaching `x-stoke-acting-as` via `workspaceFetch`)
 * and never hotlinks external URLs.
 */
export function MeetingBinaryImage({
  url,
  alt,
  className = "",
  fallback = null,
}: {
  url?: string;
  alt: string;
  className?: string;
  fallback?: React.ReactNode;
}) {
  const valid = isLocalBinaryUrl(url);
  const [blobSrc, setBlobSrc] = useState<string>("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    setBlobSrc("");
    if (!valid || !scopedWorkspace) return;
    const ctrl = new AbortController();
    let objectUrl = "";
    const user = actingAsId();
    void workspaceFetch(url, {
      method: "GET",
      signal: ctrl.signal,
      cache: "no-store",
      redirect: "error",
      headers: user ? { "x-stoke-acting-as": user } : {},
    })
      .then(async (res) => {
        if (!res.ok) throw new Error("Image unavailable");
        const blob = await res.blob();
        if (ctrl.signal.aborted) return;
        if (!isImageType(blob.type)) throw new Error("Unsupported image");
        objectUrl = URL.createObjectURL(blob);
        setBlobSrc(objectUrl);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setFailed(true);
      });
    return () => {
      ctrl.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, valid]);

  if (!valid || failed) return <>{fallback}</>;
  const src = scopedWorkspace ? blobSrc : url;
  if (!src) return <>{fallback}</>;

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function PersonAvatar({
  name,
  picUrl,
  seed,
  size = 34,
}: {
  name: string;
  picUrl?: string;
  seed?: string;
  size?: number;
}) {
  const hue = monogramHue(seed || name);
  const monogram = (
    <span
      className="avatar mtg-avatar"
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(10, Math.round(size * 0.37)),
        background: `hsl(${hue} 43% 89%)`,
        color: `hsl(${hue} 47% 27%)`,
      }}
    >
      {rosterInitials(name)}
    </span>
  );

  if (!isLocalBinaryUrl(picUrl)) return monogram;
  return (
    <span className="avatar mtg-avatar" style={{ width: size, height: size }}>
      <MeetingBinaryImage url={picUrl} alt={name} fallback={monogram} />
    </span>
  );
}

export function MaterialIcon({ kind, size = 16 }: { kind: ClientMaterial["kind"]; size?: number }) {
  switch (kind) {
    case "slide-deck":
      return <Presentation size={size} />;
    case "video-recording":
      return <Film size={size} />;
    case "floormap":
      return <MapIcon size={size} />;
    default:
      return <FileText size={size} />;
  }
}

export function MaterialRow({
  material,
  sessionLink,
}: {
  material: ClientMaterial;
  sessionLink?: { to: string; title: string };
}) {
  const size = formatBytes(material.sizeBytes);
  const isVideo = material.kind === "video-recording";
  const videoSafe = isVideo && isSafeExternalUrl(material.url);
  const provider = videoSafe ? classifyVideoProvider(material.url) : undefined;
  const downloadName = materialDownloadName(material.title, material.contentType);
  const typeLabel = isVideo
    ? provider
      ? videoProviderLabel(provider)
      : "Video"
    : friendlyContentType(material.contentType) || "File";

  return (
    <div className={`mtg-mrow${material.metadataOnly ? " is-meta-only" : ""}`}>
      <span className="mtg-mrow-icon" aria-hidden="true">
        <MaterialIcon kind={material.kind} size={16} />
      </span>
      <div className="mtg-mrow-main">
        {material.hasLocalBlob && material.url ? (
          <a
            className="mtg-mrow-title"
            href={material.url}
            download={downloadName}
            onClick={(e) => downloadBinary(e, e.currentTarget)}
          >
            {material.title}
          </a>
        ) : videoSafe && material.url ? (
          <a className="mtg-mrow-title" href={material.url} target="_blank" rel="noopener noreferrer">
            {material.title}
          </a>
        ) : (
          <span className="mtg-mrow-title">{material.title}</span>
        )}
        {(sessionLink || material.description) && (
          <div className="mtg-mrow-meta">
            {sessionLink ? (
              <Link to={sessionLink.to} className="mtg-quiet-link">
                {sessionLink.title}
              </Link>
            ) : (
              <span>{material.description}</span>
            )}
          </div>
        )}
      </div>
      <span className="mtg-mrow-type">
        {material.metadataOnly ? (
          <span title="The file itself is not stored in this archive snapshot">Not archived</span>
        ) : (
          <>
            {typeLabel}
            {size && <span className="mono"> · {size}</span>}
          </>
        )}
      </span>
    </div>
  );
}

/** A colored rule plus code for a track, matching /calendar's owner column. */
export function TrackRule({ name, color }: { name: string; color?: string }) {
  const hex = safeHexColor(color);
  const label = name.replace(/^[\s\-–·]+/, "") || name;
  return (
    <span
      className="mtg-track-rule"
      style={hex ? { borderLeftColor: hex } : ({ "--mtg-hue": trackHue(label) } as React.CSSProperties)}
    >
      {label}
    </span>
  );
}

/**
 * Speaker names: Stoke profiles are links, imported names are plain text, so
 * the difference reads at a glance without chip boxes.
 */
export function SpeakerList({
  speakers,
  limit,
}: {
  speakers: { name: string; practitionerId?: string; role?: string }[];
  limit?: number;
}) {
  const shown = typeof limit === "number" ? speakers.slice(0, limit) : speakers;
  const extra = speakers.length - shown.length;
  return (
    <span className="mtg-speakers">
      {shown.map((sp, i) => (
        <React.Fragment key={`${sp.practitionerId ?? sp.name}-${i}`}>
          {i > 0 && ", "}
          {sp.practitionerId ? (
            <Link to={personUrl(sp.practitionerId)} className="mtg-speaker is-linked">
              {sp.name}
            </Link>
          ) : (
            <span className="mtg-speaker">{sp.name}</span>
          )}
          {sp.role && sp.role !== "speaker" && <span className="mtg-speaker-role"> ({sp.role})</span>}
        </React.Fragment>
      ))}
      {extra > 0 && <span className="muted"> +{extra} more</span>}
    </span>
  );
}

/** Searchable multi-select for tracks, grouped by facet, replacing the pill wall. */
export function TrackPicker({
  groups,
  selected,
  onChange,
}: {
  groups: { facet: TrackFacet; options: TrackOption[] }[];
  selected: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const needle = q.trim().toLowerCase();
  const visible = groups
    .map((g) => ({ ...g, options: g.options.filter((o) => !needle || o.name.toLowerCase().includes(needle)) }))
    .filter((g) => g.options.length);
  const toggle = (id: string) =>
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  const total = groups.reduce((n, g) => n + g.options.length, 0);

  return (
    <div className="mtg-picker" ref={rootRef}>
      <button
        type="button"
        className="button"
        aria-haspopup="true"
        aria-expanded={open}
        data-active={selected.length > 0 || undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={15} aria-hidden="true" />
        <span>{selected.length ? `Tracks · ${selected.length}` : "Tracks"}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="mtg-picker-panel" role="dialog" aria-label="Choose tracks">
          <label className="find-field">
            <Search size={14} aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={`Filter ${total} tracks…`}
              aria-label="Filter tracks"
            />
          </label>
          <div className="mtg-picker-list">
            {visible.map((g) => (
              <fieldset key={g.facet}>
                <legend className="eyebrow">{TRACK_FACET_LABELS[g.facet]}</legend>
                {g.options.map((o) => (
                  <label key={o.id} className="mtg-picker-option">
                    <input type="checkbox" checked={selected.includes(o.id)} onChange={() => toggle(o.id)} />
                    <TrackRule name={o.name} color={o.color} />
                    <small className="mono">{o.count}</small>
                  </label>
                ))}
              </fieldset>
            ))}
            {!visible.length && <p className="muted">No tracks match “{q}”.</p>}
          </div>
          {selected.length > 0 && (
            <div className="mtg-picker-foot">
              <button type="button" className="button quiet small" onClick={() => onChange([])}>
                Clear {selected.length}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function PollCard({ poll }: { poll: MeetingPoll }) {
  const totalVotes = poll.options.reduce((sum, o) => sum + (o.votes ?? 0), 0);
  return (
    <div className="mtg-poll-card">
      <div className="mtg-poll-head">
        <BarChart3 size={16} aria-hidden="true" />
        <strong>{poll.title}</strong>
        {totalVotes > 0 && <small className="mono">{totalVotes} votes</small>}
      </div>
      {poll.helpText && <p className="muted mtg-poll-help">{poll.helpText}</p>}
      <ul className="mtg-poll-options">
        {poll.options.map((opt) => {
          const votes = opt.votes ?? 0;
          const pct = totalVotes > 0 ? Math.round((votes / totalVotes) * 100) : 0;
          return (
            <li key={opt.id} className="mtg-poll-option">
              <div className="mtg-poll-label">
                <span>{opt.text}</span>
                {totalVotes > 0 && (
                  <small className="mono">
                    {pct}% ({votes})
                  </small>
                )}
              </div>
              <div className="mtg-poll-track" aria-hidden="true">
                <div className="mtg-poll-bar" style={{ width: `${pct}%` }} />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function ThreadList({
  messages,
  mode = "chronological",
  timezone,
  emptyLabel = "No messages yet.",
  meetingTitle = "",
  newestFirst = false,
}: {
  messages: MeetingCommunication[];
  mode?: "chronological" | "qa";
  timezone?: string;
  emptyLabel?: string;
  meetingTitle?: string;
  newestFirst?: boolean;
}) {
  const built = buildThreads(messages, mode);
  const threads = newestFirst ? [...built].reverse() : built;
  if (!threads.length) {
    return <p className="muted mtg-empty-inline">{emptyLabel}</p>;
  }
  return (
    <div className="mtg-threads">
      {threads.map(({ root, replies }) => (
        <article key={root.id} className="mtg-thread">
          <MessageEntry message={root} timezone={timezone} isQa={mode === "qa"} meetingTitle={meetingTitle} />
          {replies.length > 0 && (
            <div className="mtg-thread-replies">
              {replies.map((reply) => (
                <MessageEntry key={reply.id} message={reply} timezone={timezone} isReply meetingTitle={meetingTitle} />
              ))}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

function MessageEntry({
  message,
  timezone,
  isQa = false,
  isReply = false,
  meetingTitle = "",
}: {
  message: MeetingCommunication;
  timezone?: string;
  isQa?: boolean;
  isReply?: boolean;
  meetingTitle?: string;
}) {
  const sender = communityAuthorLabel(message.senderName, meetingTitle);
  const organizer = sender === "Organizers";
  return (
    <div className={`mtg-msg${isReply ? " is-reply" : ""}${organizer ? " is-organizer" : ""}`}>
      {!organizer && (
        <PersonAvatar name={sender} seed={message.senderPractitionerId || sender} size={isReply ? 24 : 28} />
      )}
      <div className="mtg-msg-body">
        <header className="mtg-msg-head">
          {message.senderPractitionerId ? (
            <Link to={personUrl(message.senderPractitionerId)} className="mtg-msg-author">
              {sender}
            </Link>
          ) : (
            <strong className="mtg-msg-author">{sender}</strong>
          )}
          {message.sent && <time>{formatTimestamp(message.sent, timezone)}</time>}
          {isQa && message.qaStats?.answered && (
            <span className="mtg-pill mtg-pill-ok">
              <CheckCircle2 size={12} /> Answered
            </span>
          )}
          {isQa && message.qaStats?.speakerReplied && !message.qaStats.answered && (
            <span className="mtg-pill mtg-pill-accent">Speaker replied</span>
          )}
        </header>
        <LazyMarkdown text={normalizeProse(message.body)} className="mtg-msg-prose mtg-prose" />
        {isQa && message.qaStats && (typeof message.qaStats.votes === "number" || typeof message.qaStats.replies === "number") && (
          <footer className="mtg-msg-foot">
            {typeof message.qaStats.votes === "number" && (
              <span>
                <ThumbsUp size={13} /> {message.qaStats.votes}
              </span>
            )}
            {typeof message.qaStats.replies === "number" && message.qaStats.replies > 0 && (
              <span>
                <MessageSquare size={13} /> {message.qaStats.replies}
              </span>
            )}
          </footer>
        )}
      </div>
    </div>
  );
}

/** Add / remove a session from My agenda. Never navigates the row it sits in. */
export function PickButton({
  planned,
  title,
  onToggle,
  label = false,
}: {
  planned: boolean;
  title: string;
  onToggle: (planned: boolean) => void;
  /** Show a text label beside the icon (session page). */
  label?: boolean;
}) {
  return (
    <button
      type="button"
      className={`mtg-pick${planned ? " is-planned" : ""}${label ? " has-label" : ""}`}
      aria-pressed={planned}
      aria-label={label ? undefined : planned ? `Remove “${title}” from my agenda` : `Add “${title}” to my agenda`}
      title={planned ? "On my agenda. Select to remove." : "Add to my agenda"}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle(!planned);
      }}
    >
      {planned ? <Check size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
      {label && <span>{planned ? "On my agenda" : "Add to my agenda"}</span>}
    </button>
  );
}
