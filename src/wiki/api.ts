// Reading and writing wiki pages through the proxy (src/wiki/model.ts has the model; drafts and
// publishing are in src/wiki/draft.ts).
import { fhir, searchAll } from "../fhir";
import { CS_WIKI, compositionToPage, draftIdOf, pageComposition, type NewPage, type Page, type PageType, type Section } from "./model";

export const pageHref = (p: Pick<Page, "id">) => `/pages/${p.id}`;
export const editHref = (p: Pick<Page, "id">, back?: string) => `/pages/${p.id}/edit${back ? `?return=${encodeURIComponent(back)}` : ""}`;

export async function getPage(id: string): Promise<Page> {
  return compositionToPage(await fhir("GET", `Composition/${id}`));
}

/** What a page list needs of each page (tree, titles, links, who and when): no sections. */
export const LIST_ELEMENTS = "id,title,type,category,subject,extension,status,date,author,attester";
/** A space's pages without sections: the search a page list and the page titles share (one read cache entry, one HAPI scan). */
export const leanPagesQuery = (groupIds: string[]) => `Composition?subject=${groupIds.map((g) => `Group/${g}`).join(",")}&status=final,amended&_elements=${LIST_ELEMENTS}&_count=1000`;
/**
 * The published pages and templates of some spaces (Group ids), drafts left out. Pages come without
 * their sections (a ported space has 1,400 pages: whole, 8.7 MB per 500; lean, 2 MB, and small enough
 * for the read cache); templates whole, since a new page copies a template's sections.
 */
export async function listPages(groupIds: string[], type?: PageType): Promise<Page[]> {
  if (!groupIds.length) return [];
  const subject = `Composition?subject=${groupIds.map((g) => `Group/${g}`).join(",")}&status=final,amended`;
  const [lean, templates] = await Promise.all([
    type === "wiki-template" ? [] : type ? searchAll(`${subject}&type=${encodeURIComponent(`${CS_WIKI}|${type}`)}&_elements=${LIST_ELEMENTS}&_count=1000`, true) : searchAll(leanPagesQuery(groupIds), true),
    type === "wiki-page" ? [] : searchAll(`${subject}&type=${encodeURIComponent(`${CS_WIKI}|wiki-template`)}&_count=500`, true),
  ]);
  const whole = new Map(templates.map((c) => [c.id, c]));
  const cs = [...lean.map((c) => whole.get(c.id) ?? c), ...templates.filter((c) => !lean.some((l) => l.id === c.id))];
  return cs.map(compositionToPage).filter((p) => !p.draftOf);
}

/** Pages as a tree: each page's children in order (page-order, then title). */
export function pageTree(pages: Page[]): { roots: Page[]; children: (id: string) => Page[] } {
  const ids = new Set(pages.map((p) => p.id));
  const sort = (xs: Page[]) => xs.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.title.localeCompare(b.title));
  const by = new Map<string, Page[]>();
  for (const p of pages) if (p.parent && ids.has(p.parent)) by.set(p.parent, [...(by.get(p.parent) || []), p]);
  return { roots: sort(pages.filter((p) => !p.parent || !ids.has(p.parent))), children: (id) => sort(by.get(id) || []) };
}

/** Create a page (status final); the proxy stamps author, attester, date and the narrative. */
export async function createPage(p: NewPage): Promise<Page> {
  return compositionToPage(await fhir("POST", "Composition", pageComposition(p)));
}

/** A new page's sections from a template: a copy, so later template edits never change the page. */
export function fromTemplate(t: Page): { sections: Section[]; fromTemplate: string } {
  return { sections: structuredClone(t.sections), fromTemplate: `Composition/${t.id}/_history/${t.versionId}` };
}

/**
 * Delete a page with its draft and comments, in one transaction (the proxy refuses a page that
 * still has child pages).
 */
export async function deletePage(p: Page) {
  const [draft, comms] = await Promise.all([
    searchAll(`Composition?_id=${draftIdOf(p.id)}&_elements=id`, true),
    searchAll(`Communication?part-of=Composition/${p.id}&_elements=id&_count=500`, true),
  ]);
  await fhir("POST", "", {
    resourceType: "Bundle", type: "transaction",
    entry: [
      ...draft.map((d) => ({ request: { method: "DELETE", url: `Composition/${d.id}` } })),
      ...comms.map((c) => ({ request: { method: "DELETE", url: `Communication/${c.id}` } })),
      { request: { method: "DELETE", url: `Composition/${p.id}` } },
    ],
  });
}
