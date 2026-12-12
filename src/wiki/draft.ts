// Drafts and publishing: the one module that writes a page's content. Real-time co-editing
// (src/wiki/coedit.ts) saves through it.
//
//   getDraft(pageId)                  the page's shared draft (Composition/<page id>-draft), if any
//   saveDraft(page, content, base?, lineage?)
//                                     PUT the draft: a new one, or `base` (the version last read or
//                                     written) under If-Match (409: it changed since). `lineage`
//                                     names the co-editing session saving it (X-Stoke-Doc-Lineage;
//                                     the proxy stamps it on the draft). The proxy adds the editor
//                                     and the session's co-editors to the draft's author[].
//   publishDraft(page, draft)         POST Composition/<page id>/$publish (If-Match: the draft's
//                                     version): the proxy copies the draft into the page as a new
//                                     version (the draft stays: a snapshot), with a Provenance naming
//                                     the publisher and everyone who wrote the draft since the last
//                                     publish
//   discardDraft(draft)               DELETE the draft (back to the published page)
import { fhir, searchAll } from "../fhir";
import { compositionToPage, contentOf, draftComposition, draftIdOf, markdownToSections, sectionsToMarkdown, type Page, type PageContent } from "./model";

export async function getDraft(pageId: string): Promise<Page | undefined> {
  const [c] = await searchAll(`Composition?_id=${draftIdOf(pageId)}`, true);
  return c ? compositionToPage(c) : undefined;
}

export async function saveDraft(page: Page, content: PageContent, base?: Page, lineage?: string): Promise<Page> {
  const body = draftComposition(page.raw, content, base?.raw);
  return compositionToPage(await fhir("PUT", `Composition/${draftIdOf(page.id)}`, body, {
    ...(base?.versionId ? { "if-match": `W/"${base.versionId}"` } : {}),
    ...(lineage ? { "x-stoke-doc-lineage": lineage } : {}),
  }));
}

export async function publishDraft(page: Page, draft: Page, summary?: string): Promise<Page> {
  return compositionToPage(await fhir("POST", `Composition/${page.id}/$publish`, undefined, {
    ...(draft.versionId ? { "if-match": `W/"${draft.versionId}"` } : {}),
    ...(page.versionId ? { "x-stoke-page-version": page.versionId } : {}),
    ...(summary?.trim() ? { "x-stoke-change-summary": encodeURIComponent(summary.trim().slice(0, 240)) } : {}),
  }));
}

export async function discardDraft(draft: Page) {
  await fhir("DELETE", `Composition/${draft.id}`);
}

/** The page's content as the editor shows it: a title and one Markdown text. */
export const toText = (c: PageContent) => sectionsToMarkdown(c.sections);
export const fromText = (page: Page, title: string, markdown: string): PageContent => ({ ...contentOf(page), title: title.trim() || page.title, sections: markdownToSections(markdown) });
