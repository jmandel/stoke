// Slides & Videos (/meetings/:eventId/materials): slide decks, recordings and other
// documents as single-link hairline rows. Floor plans (whatever Whova typed them as)
// live on the Venue tab instead.

import React, { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { Link } from "../workspace";
import { ReadFailure } from "../ReadFailure";
import type { MeetingEvent, MeetingSession } from "../../src/meetings/model";
import { materialGroup, meetingUrl, sessionUrl, type ClientMaterial, type MaterialGroup } from "./helpers";
import { MaterialRow } from "./components";

const GROUPS: readonly { id: Exclude<MaterialGroup, "venue">; label: string }[] = [
  { id: "slides", label: "Slides" },
  { id: "recordings", label: "Recordings" },
  { id: "documents", label: "Documents" },
];

export function MaterialsView({
  meeting,
  materials,
  sessions,
  loading,
  error,
  retry,
}: {
  meeting: MeetingEvent;
  materials?: ClientMaterial[];
  sessions?: MeetingSession[];
  loading: boolean;
  error?: string;
  retry: () => void;
}) {
  const [group, setGroup] = useState<MaterialGroup | "all">("all");
  const [query, setQuery] = useState("");

  const sessionsById = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);
  const items = useMemo(() => (materials ?? []).filter((m) => materialGroup(m) !== "venue"), [materials]);
  const venueDocs = (materials ?? []).length - items.length;

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const m of items) c[materialGroup(m)] = (c[materialGroup(m)] ?? 0) + 1;
    return c;
  }, [items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((m) => {
      if (group !== "all" && materialGroup(m) !== group) return false;
      if (!q) return true;
      const sessionTitles = m.sessionIds.map((sid) => sessionsById.get(sid)?.title).filter(Boolean).join(" ");
      return [m.title, m.description, sessionTitles].filter(Boolean).join(" ").toLowerCase().includes(q);
    });
  }, [items, group, query, sessionsById]);

  if (error) return <ReadFailure retry={retry}>Couldn’t load slides &amp; videos ({error}).</ReadFailure>;
  if (loading && !materials) {
    return (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading materials…
      </div>
    );
  }
  if (!items.length) {
    return (
      <p className="muted mtg-empty-line">
        No slides, documents or recordings are linked to this meeting.
      </p>
    );
  }

  const visible = GROUPS.filter((g) => filtered.some((m) => materialGroup(m) === g.id));

  return (
    <div className="mtg-materials">
      <div className="mtg-agenda-bar">
        <div className="mtg-seg" role="group" aria-label="Type">
          <button type="button" aria-pressed={group === "all"} onClick={() => setGroup("all")}>
            All <small className="mono">{items.length}</small>
          </button>
          {GROUPS.map((g) =>
            counts[g.id] ? (
              <button key={g.id} type="button" aria-pressed={group === g.id} onClick={() => setGroup(g.id)}>
                {g.label} <small className="mono">{counts[g.id]}</small>
              </button>
            ) : null,
          )}
        </div>
        <label className="find-field mtg-agenda-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search titles and sessions…"
            aria-label="Search materials"
          />
          {query && (
            <button type="button" className="icon-button" aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={14} />
            </button>
          )}
        </label>
      </div>

      {!visible.length ? (
        <p className="muted mtg-empty-line">No materials match “{query}”.</p>
      ) : (
        visible.map((g) => {
          const list = filtered
            .filter((m) => materialGroup(m) === g.id)
            .sort((a, b) => a.title.localeCompare(b.title));
          return (
            <section key={g.id} className="mtg-mgroup">
              <h2>
                {g.label} <small className="mono">{list.length}</small>
              </h2>
              <div className="mtg-mlist">
                {list.map((m) => {
                  const linked = m.sessionIds.map((sid) => sessionsById.get(sid)).find(Boolean);
                  return (
                    <MaterialRow
                      key={m.id}
                      material={m}
                      sessionLink={
                        linked && linked.title !== m.title
                          ? { to: sessionUrl(meeting.eventId, linked), title: linked.title }
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            </section>
          );
        })
      )}

      {venueDocs > 0 && (
        <p className="mtg-footnote">
          Floor plans are on the <Link to={meetingUrl(meeting.eventId, "venue")}>Venue</Link> tab.
        </p>
      )}
    </div>
  );
}
