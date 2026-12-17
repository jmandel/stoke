// What a server holds, for rewriting links in ported content (src/port/links.ts): its ported
// Confluence pages (Composition cf-<page id>, in Group cf-<space key>), its mirrored Jira issues and
// trackers (for JQL). Used by the port and mirror scripts and the in-place link migration, which read
// HAPI directly.
import { CS_WIKI } from "../wiki/model";
import { SYS_ISSUE_KEY, TRACKERS_QUERY, joinTrackers, type Tracker } from "../model";
import { translateJql } from "./jql";
import { translatedSearch, type LinkResolver, type PageHit } from "./links";

export interface ServerPage { id: string; title: string; group?: string; sections: string[] }
export interface ServerLinks {
  pages: Map<string, ServerPage>;
  /** Pages by lower-cased title (to tell whether [[Title]] reaches one page). */
  byTitle: Map<string, ServerPage[]>;
  /** A Confluence space key (upper case) -> its Group id. */
  groupOf: Map<string, string>;
  mirrored: Set<string>;
  trackers: Tracker[];
  filters?: Record<string,string>;
  people: Set<string>;
}

type All = (path: string) => Promise<any[]>;

/** Read what the resolver needs. `sections`: also the `##` section titles of ported pages (for Confluence anchors). */
export async function loadServerLinks(all: All, opts: { sections?: boolean } = {}): Promise<ServerLinks> {
  const pagesRaw = await all(`Composition?type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)}&status=final,amended&_elements=id,title,subject,extension${opts.sections ? ",section" : ""}`);
  const pages = new Map<string, ServerPage>();
  const byTitle = new Map<string, ServerPage[]>();
  for (const c of pagesRaw) {
    if ((c.extension || []).some((e: any) => e.url?.endsWith("/draft-of"))) continue;
    const p: ServerPage = { id: c.id, title: c.title ?? "", group: c.subject?.reference?.replace(/^Group\//, ""), sections: (c.section || []).map((s: any) => s.title).filter(Boolean) };
    pages.set(c.id, p);
    const k = p.title.toLowerCase();
    byTitle.set(k, [...(byTitle.get(k) ?? []), p]);
  }
  const groupOf = new Map<string, string>();
  for (const g of await all("Group?_elements=id")) if (g.id.startsWith("cf-")) groupOf.set(g.id.slice(3).toUpperCase(), g.id);
  const trackers = joinTrackers(await all(TRACKERS_QUERY.replace(/[?&]_count=\d+/, ""))).trackers;
  const mirrored = new Set<string>();
  for (const t of trackers.filter((x) => x.source)) for (const task of await all(`Task?tracker=Basic/${t.id}&_elements=identifier`)) {
    const k = task.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value;
    if (k) mirrored.add(k);
  }
  const people = new Set<string>((await all("Practitioner?_elements=id")).map((x: any) => x.id as string).filter((id: string) => id.startsWith("jira-")));
  return { pages, byTitle, groupOf, mirrored, trackers, people };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "");

/**
 * The resolver for text written in Group `from` (a page's space; undefined for issues and comments):
 * a ported page is `[[Title]]` when that reaches it (the same space, or a title no other page has),
 * else a plain link to /pages/<id>.
 */
export function serverResolver(s: ServerLinks, from?: string): LinkResolver {
  const hit = (p: ServerPage | undefined): PageHit | undefined => {
    if (!p) return undefined;
    const same = s.byTitle.get(p.title.toLowerCase()) ?? [];
    const reaches = p.group === from ? same.filter((x) => x.group === from).length === 1 : same.length === 1;
    return { ...(reaches ? { title: p.title } : {}), path: `/pages/${p.id}`, sections: p.sections };
  };
  const jqlCtx = { trackers: s.trackers, filter: (id: string) => s.filters?.[id], user: (u: string) => (s.people.has(`jira-${slug(u)}`) ? `jira-${slug(u)}` : undefined) };
  return {
    page: (t) => {
      if (t.id) return hit(s.pages.get(`cf-${t.id}`));
      if (!t.title) return undefined;
      const g = t.space ? s.groupOf.get(t.space.toUpperCase()) : from;
      return hit((s.byTitle.get(t.title.toLowerCase()) ?? []).find((p) => p.id.startsWith("cf-") && p.group === g));
    },
    issue: (k) => s.mirrored.has(k),
    tracker: key => s.trackers.some(t => t.key === key),
    jql: q => translatedSearch(translateJql(q, jqlCtx)),
  };
}
