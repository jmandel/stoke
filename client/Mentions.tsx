import {pageUrl} from "../src/wiki/urls";
import { useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { onNotice, watchKind } from "../src/live/client";
import { commToComment, taskToIssue } from "../src/model";
import { isPageResource } from "../src/wiki/model";
import { peopleIndex } from "./mentionHandles";
import { Avatar } from "./Avatar";
import { read } from "./api";
import { useData } from "./useData";
import { Link, useWorkspace } from "./workspace";

type Mention = { id: string; to: string; title: string; author?: string; body?: string; at: string };
async function mentions(me: string, kind: "comment" | "page", limit: number, signal: AbortSignal) {
  const who = "Practitioner/" + me;
  const query =
    kind === "comment"
      ? "Communication?recipient=" + who + "&_sort=-sent&_include=Communication:part-of"
      : "Composition?mentioned=" +
        who +
        "&status=final,amended&category:not=archived&_sort=-_lastUpdated&_elements=id,title,meta";
  let path = query + "&_count=20";
  const rows: Mention[] = [];
  const seen = new Set<string>();
  while (path && !seen.has(path)) {
    seen.add(path);
    const bundle = await read(path, signal);
    const targets = new Map<string, any>();
    for (const { resource: r } of bundle.entry ?? []) if (r) targets.set(r.resourceType + "/" + r.id, r);
    for (const { resource: r, search } of bundle.entry ?? []) {
      if (!r || search?.mode === "include") continue;
      if (kind === "page" && r.resourceType === "Composition") {
        rows.push({ id: r.id, to: pageUrl(r), title: r.title, at: r.meta.lastUpdated });
      } else if (
        kind === "comment" &&
        r.resourceType === "Communication" &&
        r.recipient?.some((x: any) => x.reference === who)
      ) {
        const c = commToComment(r),
          target = targets.get(c.about);
        if (!target) continue;
        const task = target.resourceType === "Task" ? taskToIssue(target) : null;
        if (!task && (!isPageResource(target) || target.status === "preliminary")) continue;
        const base = task ? "/browse/" + task.key : pageUrl(target);
        rows.push({
          id: r.id,
          to: base + "?comment=" + r.id,
          title: task ? task.key + " · " + task.summary : target.title,
          at: c.created,
          author: c.author,
          body: c.body,
        });
      }
    }
    const next = bundle.link?.find((l: any) => l.relation === "next")?.url;
    if (!next || rows.length >= limit) return { rows: rows.slice(0, limit), more: !!next || rows.length > limit };
    path =
      new URL(next, location.origin + "/fhir/").pathname.split("/fhir/").pop()! +
      new URL(next, location.origin + "/fhir/").search;
  }
  return { rows, more: false };
}

function MentionsList({ me, kind }: { me: string; kind: "comment" | "page" }) {
  const users = useWorkspace((s) => s.users);
  const [limit, extend] = useState(20);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const stop = watchKind(kind);
    let timer: number;
    const off = onNotice((n) => {
      if (
        n.slot !== "gap" &&
        !(
          n.slot === "kind" &&
          n.refs.some((ref) => ref.startsWith(kind === "comment" ? "Communication/" : "Composition/"))
        )
      )
        return;
      clearTimeout(timer);
      timer = window.setTimeout(() => refresh((n) => n + 1), 300);
    });
    return () => {
      clearTimeout(timer);
      stop();
      off();
    };
  }, [kind]);
  const { data, error } = useData("mentions-" + kind, (s) => mentions(me, kind, limit, s), revision + "-" + limit);
  return (
    <section className="pulse">
      <h2>{kind === "comment" ? "Comments" : "Published pages"}</h2>
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <span className="spinner" />
      ) : data.rows.length ? (
        <>
          {data.rows.map((row) => (
            <Link className="mention-row" key={row.id} to={row.to}>
              {row.author ? <Avatar id={row.author} size={28} /> : <FileText size={18} />}
              <span>
                <strong>{row.author ? users.get(row.author)?.name || row.author : row.title}</strong>
                {row.body && (
                  <>
                    <span>{peopleIndex(users).display(row.body)}</span>
                    <small>{row.title}</small>
                  </>
                )}
              </span>
              <time dateTime={row.at} title={new Date(row.at).toLocaleString()}>
                {new Date(row.at).toLocaleDateString(undefined, { dateStyle: "medium" })}
              </time>
            </Link>
          ))}
          {data.more && (
            <button className="button small" onClick={() => extend(limit + 20)}>
              Show more
            </button>
          )}
        </>
      ) : (
        <p className="muted">No {kind === "comment" ? "comments" : "published pages"} mention you.</p>
      )}
    </section>
  );
}
export function Mentions({ me }: { me: string }) {
  return (
    <div className="home-grid inbox-grid">
      <MentionsList me={me} kind="comment" />
      <aside>
        <MentionsList me={me} kind="page" />
      </aside>
    </div>
  );
}
