import { pageQuestionnaire } from "../../src/wiki/structured";
import { compositionToPage } from "../../src/wiki/model";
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
export function pageRow(c: any) {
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
