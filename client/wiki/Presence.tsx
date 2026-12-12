import React from "react";
import { Avatar } from "../Avatar";
import { useHere, usePeople, useEditing } from "../../src/live/presenceClient";

export function Presence({ pageId, space, editing = false }: { pageId: string; space?: string; editing?: boolean }) {
  const subject = "Composition/" + pageId;
  useHere(subject, space);
  useEditing(subject, "page", editing);
  const people = usePeople({ subject, space });
  if (!people.length) return null;
  return (
    <span className="folio-people">
      {people.slice(0, 4).map((p) => {
        const who = p.name + (p.via ? " via " + p.via.label : "") + " · " + p.state;
        return (
          <span key={p.session} data-state={p.state} title={who} aria-label={who}>
            <Avatar id={p.who} size={25} />
            {p.via && <small>{p.via.label}</small>}
          </span>
        );
      })}
      {people.length > 4 && <small>+{people.length - 4}</small>}
    </span>
  );
}
