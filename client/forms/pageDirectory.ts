import { pageQuestionnaire } from "../../src/wiki/structured";
import { compositionToPage } from "../../src/wiki/model";
import type { Questionnaire } from "../../src/forms/model";
import { ApiError, all, read } from "../api";
import { filterPath } from "../filterParams";

// Contained questionnaires are pinned to the wiki template revision. Group
// revisions of that template together without grouping unrelated local schemas.
export function pageTemplateId(c: any) {
  const form = pageQuestionnaire(c);
  if (form !== "#page-schema") return form;
  const id = compositionToPage(c).fromTemplate?.split("/")[1];
  return id ? "wiki:" + id : undefined;
}
export function pagesPath(template?: string) {
  return filterPath("/forms", { tab: "pages", template: template || "" });
}
export interface StructuredPageRow {
  id: string;
  title: string;
  space?: string;
  template?: string;
  date?: string;
}
export interface StructuredPagesDirectory {
  pages: StructuredPageRow[];
  forms: Questionnaire[];
  wikiTemplates: Record<string, string>;
}
export function pageRow(c: any): StructuredPageRow {
  const page = compositionToPage(c);
  return {
    id: page.id,
    title: page.title,
    space: page.space,
    template: pageTemplateId(c),
    date: (page.published || page.date)?.slice(0, 10),
  };
}
export const pagesQuery =
  "Composition?structured-questionnaire:missing=false&type=wiki-page&status=final,amended&category:not=archived&_count=500&_sort=_id&_total=none&_elements=title,subject,date,attester,extension";

export async function loadStructuredPagesDirectory(signal: AbortSignal): Promise<StructuredPagesDirectory> {
  const ssr = (globalThis as any).__stokeSsr;
  if (ssr?.structuredPages && Array.isArray(ssr.structuredPages.pages)) {
    const data = ssr.structuredPages as StructuredPagesDirectory;
    delete ssr.structuredPages;
    return data;
  }
  try {
    return await read<StructuredPagesDirectory>("Composition/$structured-pages", signal);
  } catch (e) {
    if (!(e instanceof ApiError) || ![404, 405, 501].includes(e.status)) throw e;
  }
  const [rawPages, forms] = await Promise.all([
    all(pagesQuery, signal),
    all<Questionnaire>(
      "Questionnaire?_has:Composition:structured-questionnaire:status=final,amended&_elements=url,title,name&_count=500&_sort=_id",
      signal,
    ),
  ]);
  const pages = rawPages.map(pageRow);
  const wikiIds = Array.from(
    new Set(pages.flatMap((p) => (p.template?.startsWith("wiki:") ? [p.template.slice(5)] : []))),
  );
  const wikiTemplates: Record<string, string> = {};
  if (wikiIds.length) {
    for (const template of await all("Composition?_elements=title&_count=500&_id=" + wikiIds.join(","), signal)) {
      if (template?.id && template.title) wikiTemplates[template.id] = template.title;
    }
  }
  return { pages, forms, wikiTemplates };
}

// A template can have multiple version-specific resource ids. Group only by
// canonical URL, never by title. Keep a resource id usable as a deep link.
export function templateFamilies(forms: { id?: string; url?: string }[]) {
  const representative = new Map<string, string>();
  const families = new Map<string, string>();
  for (const { id, url } of forms) {
    if (!id || !url) continue;
    const first = representative.get(url) ?? id;
    representative.set(url, first);
    families.set(id, first);
  }
  return (id: string) => families.get(id) ?? id;
}
