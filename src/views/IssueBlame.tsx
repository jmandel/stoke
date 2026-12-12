// Per-field blame and "changed since you last looked" for an issue (docs/realtime-design.md
// section 4): who last changed each field, read from the Task's versions (modified-by, or the
// reporter for the first) and their Provenance (the agent, a restore); and which fields others
// changed since this person last opened the issue (last-seen version per person and issue, kept
// in this browser's localStorage).
import React, { useEffect, useRef, useState } from "react";
import { taskToIssue, type Issue } from "../model";
import { seenValue, type IssueField } from "../issuePatch";
import { loadProvenance, loadVersions, useStore } from "../store";
import { UserName, timeAgo } from "../ui";
import { viaOf } from "../agent/model";

export type BlameField = IssueField | "labels" | "links";
const FIELDS: BlameField[] = ["status", "summary", "description", "type", "priority", "assignee", "parent", "due", "points", "labels", "links"];
const valueOf = (f: BlameField, i: Issue) => (f === "labels" ? JSON.stringify([...i.labels].sort()) : f === "links" ? JSON.stringify(i.links.map((l) => `${l.type} ${l.target}`).sort()) : seenValue(f, i));

export interface BlameEntry { who?: string; at: string; version: string; via?: { device: string; label: string }; restoredFrom?: string; created: boolean }
export interface IssueBlame { blame: Map<BlameField, BlameEntry>; changed: Set<BlameField>; lastSeen?: string }

const seenKey = (me: string, id: string) => `stoke.seen.${me || "anonymous"}.Task/${id}`;

export function useIssueBlame(i: Issue): IssueBlame {
  const me = useStore((s) => s.me);
  // The version this person saw last time, read once per issue before it is moved forward.
  const base = useRef<{ id: string; me: string; v?: string } | undefined>(undefined);
  if (!base.current || base.current.id !== i.id || base.current.me !== me) base.current = { id: i.id, me, v: localStorage.getItem(seenKey(me, i.id)) ?? undefined };
  const lastSeen = base.current.v;
  const [out, setOut] = useState<IssueBlame>({ blame: new Map(), changed: new Set(), lastSeen });
  useEffect(() => { if (i.versionId) localStorage.setItem(seenKey(me, i.id), i.versionId); }, [me, i.id, i.versionId]);
  useEffect(() => {
    let off = false;
    Promise.all([loadVersions(`Task/${i.id}`), loadProvenance(`Task/${i.id}`)]).then(([versions, prov]) => {
      if (off) return;
      const blame = new Map<BlameField, BlameEntry>();
      const changed = new Set<BlameField>();
      let prev: Issue | undefined;
      for (const [k, v] of versions.entries()) {
        const x = taskToIssue(v);
        const version = v.meta?.versionId;
        const p = prov.get(version);
        const via = viaOf(v) ?? p?.via;
        const e: BlameEntry = { who: k === 0 ? x.reporter ?? x.modifiedBy : x.modifiedBy, at: v.meta?.lastUpdated, version, via, restoredFrom: p?.restoredFrom, created: k === 0 };
        const others = e.who !== me || Boolean(via);
        for (const f of FIELDS) {
          if (prev && valueOf(f, prev) === valueOf(f, x)) continue;
          blame.set(f, e);
          if (prev && lastSeen != null && Number(version) > Number(lastSeen) && others) changed.add(f);
        }
        prev = x;
      }
      setOut({ blame, changed, lastSeen });
    }).catch(() => {});
    return () => { off = true; };
  }, [i.id, i.versionId, me, lastSeen]);
  return out;
}

/** For a field label's tooltip: "Last changed by Lloyd via agent (Claude), 3 hours ago (v7)". */
export function blameTitle(e: BlameEntry | undefined, name: (id?: string) => string): string | undefined {
  if (!e) return;
  const who = `${e.who ? name(e.who) : "the import"}${e.via ? ` via agent (${e.via.label})` : ""}`;
  return `${e.created ? "Set when created" : e.restoredFrom ? `Restored from v${e.restoredFrom}` : "Last changed"} by ${who}, ${timeAgo(e.at)} (v${e.version})`;
}

/**
 * "by Lloyd via agent (Claude) · 3h ago" under a field that has changed since the issue was
 * created; values unchanged since creation say so only in the tooltip, to keep Details quiet.
 */
export function BlameLine({ e, changed, label }: { e?: BlameEntry; changed?: boolean; label?: string }) {
  if (!e || (e.created && !changed)) return null;
  const how = e.created ? "Set when created" : e.restoredFrom ? `Restored from v${e.restoredFrom}` : "Last changed";
  return (
    <span className="field-blame" title={`${how}${e.who ? "" : " by the import"} · v${e.version} · ${new Date(e.at).toLocaleString()}`}>
      {changed && <span className="new-tag" title="Changed by someone else since you last looked">changed</span>}
      {label && <>{label} </>}{e.created ? "set at creation by " : e.restoredFrom ? "restored by " : "by "}{e.who ? <UserName id={e.who} /> : "import"}{e.via && <> via agent ({e.via.label})</>} · {timeAgo(e.at)}
    </span>
  );
}
