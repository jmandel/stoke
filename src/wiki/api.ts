// Reading and writing wiki pages through the proxy (src/wiki/model.ts has the model; drafts and
// publishing are in src/wiki/draft.ts).
import { saveDraft } from "./draft";
import { fhir, searchAll } from "../fhir";
import { CS_WIKI, compositionToPage, draftIdOf, pageComposition, type NewPage, type Page, type PageType, type Section } from "./model";

export const pageHref = (p: Pick<Page, "id">) => `/pages/${p.id}`;
export const editHref = (p: Pick<Page, "id">, back?: string) => `/pages/${p.id}/edit${back ? `?return=${encodeURIComponent(back)}` : ""}`;

export async function getPage(id: string): Promise<Page> {
  return compositionToPage(await fhir("GET", `Composition/${id}`));
}

/** The published pages and templates of some spaces (Group ids), drafts left out. */
export async function listPages(groupIds: string[], type?: PageType): Promise<Page[]> {
  if (!groupIds.length) return [];
  const cs = await searchAll(`Composition?subject=${groupIds.map((g) => `Group/${g}`).join(",")}&status=final,amended&category:not=archived${type ? `&type=${encodeURIComponent(`${CS_WIKI}|${type}`)}` : ""}&_count=500`, true);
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

/**
 * A page has a stable URL before its first publication. Reserve a title-only
 * preliminary Composition, then seed its shared draft. Neither is returned by
 * published searches. Callers may supply a deterministic id for meeting days.
 */
export async function startPage(p: NewPage): Promise<Page> {
  const body = pageComposition({ ...p, sections: [] });
  body.status = "preliminary";
  delete body.attester;
  const created = p.id ? await fhir("PUT", "Composition/" + p.id, body) : await fhir("POST", "Composition", body);
  const page = compositionToPage(created);
  try {
    await saveDraft(page, p);
  } catch (e) {
    throw new Error("Reserved the page at " + editHref(page) + " but could not start its draft. Open that link before creating another. " + (e as Error).message);
  }
  return page;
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
