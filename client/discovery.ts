import {pageUrl} from "../src/wiki/urls";
import { type Space, type User, taskToIssue } from "../src/model";
import { compile, requestPath } from "./issues/query";
import { fullTextPages } from "../src/scan";
import { archiveRoot } from "../src/wiki/archive";

export const modes = ["pages", "issues", "comments", "people", "forms"] as const;
export type Mode = (typeof modes)[number];
export type Search = { q: string; mode: Mode; space?: string; body?: boolean; start?: number };
export const size = 20;
export function findPath({ q, mode, space, body, start }: Search) {
  const params = new URLSearchParams({ q, in: mode });
  if (mode === "pages" || mode === "issues") {
    if (space) params.set("space", space);
    if (body) params.set("body", "1");
  }
  if (start) params.set("start", String(start));
  return "/find?" + params;
}
export function parseFind(href: string): Search {
  const p = new URLSearchParams(href.split("?")[1]);
  const mode = modes.find((k) => p.get("in") === k) ?? "pages";
  const start = Number(p.get("start"));
  return {
    mode,
    q: p.get("q")?.trim() || "",
    space: p.get("space") || undefined,
    body: p.get("body") === "1",
    start: Number.isSafeInteger(start) && start > 0 ? start : 0,
  };
}
export function issueExpression({ q, space, body }: Search) {
  return (
    (space ? "space = " + JSON.stringify(space) + " AND " : "") +
    (body ? "text" : "summary") +
    " ~ " +
    JSON.stringify(q)
  );
}
export type Hit = { title: string; to: string; context: string; when?: string; person?: User };
type Read = (url: string) => Promise<any>;
// Full-text totals can count candidates before relational filters. Read one
// extra match and advance by match rows, excluding _include resources.
export async function discover(s: Search, spaces: Space[], users: Map<string, User>, read: Read) {
  const { mode, q, body, start = 0 } = s;
  const space = spaces.find((x) => x.key === s.space);
  if (s.space && (!space || !["issues", "pages"].includes(mode)))
    throw Error("That scope is unavailable. Choose a space or search all of Stoke.");
  if (mode === "people") {
    const all = [...users.values()]
      .filter((u) => (u.name + " " + u.id + " " + (u.login || "")).toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return {
      hits: all.slice(start, start + size).map((person): Hit => ({
        title: person.name,
        to: "/people/" + person.id,
        context: person.login || person.id,
        person,
      })),
      more: all.length > start + size,
    };
  }
  const type = { pages: "Composition", issues: "Task", comments: "Communication", forms: "Questionnaire" }[mode];
  const term = encodeURIComponent(q);
  const ref = space ? "Group/" + space.id : "";
  const filter = {
    pages:
      "type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject,date,category,status&_sort=-date,_id&" +
      (ref ? "subject=" + ref + "&" : "") +
      (body ? "_text" : "title:contains") +
      "=" +
      term,
    issues:
      "_elements=identifier,description,lastModified,extension&_sort=-modified,_id&" +
      (ref ? "space=" + ref + "&" : "") +
      (body ? "_text" : "summary:contains") +
      "=" +
      term,
    comments: "_sort=-sent,_id&_include=Communication:part-of&_content=" + term,
    forms: "status=active&_sort=title,_id&_elements=title,date&title:contains=" + term,
  }[mode];
  let resources: any[] = [],
    rows: any[] = [],
    more = false;
  if (mode === "comments" || (mode === "pages" && body)) {
    // Reuse the same cached HAPI search session when navigating by URL.
    // Only matching rows advance the cursor, never included parents.
    const chunk = mode === "comments" ? size : 100;
    let offset = 0;
    for await (const page of fullTextPages(type + "?" + filter + "&_total=none&_count=" + chunk, read)) {
      if (start < offset + page.matches.length) {
        const rest = page.matches.slice(Math.max(0, start - offset));
        resources.push(...page.included);
        rows.push(...rest);
        more = rows.length > size || page.more;
        if (rows.length >= size) break;
      }
      offset += page.matches.length;
    }
  } else {
    const path =
      mode === "issues" && body
        ? requestPath(compile(issueExpression(s), { spaces, users, trackers: [], me: "" }), start, size + 1)
        : type + "?" + filter + "&_total=none&_count=" + (size + 1) + "&_offset=" + start;
    const bundle = await read(path);
    if (bundle?.resourceType !== "Bundle") throw Error("Unexpected search response");
    rows = (bundle.entry || []).map((e: any) => e.resource).filter((r: any) => r?.resourceType === type);
    more = rows.length > size;
  }
  const hits: Hit[] = [];
  const code = (id: string) => spaces.find((s) => s.id === id)?.key;
  for (const r of rows.slice(0, size)) {
    if (mode === "pages") {
      if (archiveRoot(r) || !["final", "amended"].includes(r.status) || (ref && r.subject?.reference !== ref)) continue;
      hits.push({
        title: r.title || r.id,
        to: pageUrl(r),
        context: code(r.subject?.reference?.split("/")[1]) || "Page",
        when: r.date,
      });
    } else if (mode === "issues") {
      const i = taskToIssue(r);
      if (i.key && (!space || i.space === space.id))
        hits.push({
          title: i.summary || i.key,
          to: "/browse/" + i.key,
          context: [i.key, code(i.space)].filter(Boolean).join(" · "),
          when: r.lastModified,
        });
    } else if (mode === "forms") {
      hits.push({ title: r.title || r.id, to: "/forms/" + r.id, context: "Form", when: r.date });
    } else {
      const parent = r.partOf?.[0]?.reference;
      const target = resources.find((v: any) => v.resourceType + "/" + v.id === parent);
      const issue = target?.resourceType === "Task" ? taskToIssue(target) : undefined;
      const published =
        target?.resourceType === "Composition" && ["final", "amended"].includes(target.status) && !archiveRoot(target);
      if (!published && !issue?.key) continue;
      const text = String(r.payload?.[0]?.contentString || "Comment").replace(/\s+/g, " ");
      const pos = Math.max(0, text.toLowerCase().indexOf(q.toLowerCase()) - 60);
      hits.push({
        title: (pos ? "…" : "") + text.slice(pos, pos + 220) + (text.length > pos + 220 ? "…" : ""),
        context: issue?.key || target.title || "Page",
        when: r.sent,
        to: issue ? "/browse/" + issue.key + "#" + r.id : pageUrl(target) + "?comment=" + r.id,
      });
    }
  }
  return { hits, more };
}
