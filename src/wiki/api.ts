// Reading and writing wiki pages through the proxy (src/wiki/model.ts has the model; drafts and
// publishing are in src/wiki/draft.ts).
import { saveDraft } from "./draft";
import { fhir } from "../fhir";
import { compositionToPage, pageComposition, type NewPage, type Page, type Section } from "./model";

export const editHref = (p: Pick<Page, "id">, back?: string) => `/pages/${p.id}/edit${back ? `?return=${encodeURIComponent(back)}` : ""}`;

export async function getPage(id: string): Promise<Page> {
  return compositionToPage(await fhir("GET", `Composition/${id}`));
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
