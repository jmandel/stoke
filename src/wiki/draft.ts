import { structuredContent } from "./structured";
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
import { fhir, FhirError, searchAll } from "../fhir";
import { compositionToPage, contentOf, draftComposition, draftIdOf, sectionsToMarkdown, type Page, type PageContent } from "./model";

export async function getDraft(pageId: string): Promise<Page | undefined> {
  const [c] = await searchAll(`Composition?_id=${draftIdOf(pageId)}`);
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
  try {
    return compositionToPage(await fhir("POST", `Composition/${page.id}/$publish`, undefined, {
      ...(draft.versionId ? { "if-match": `W/"${draft.versionId}"` } : {}),
      ...(page.versionId ? { "x-stoke-page-version": page.versionId } : {}),
      ...(summary?.trim() ? { "x-stoke-change-summary": encodeURIComponent(summary.trim().slice(0, 240)) } : {}),
    }));
  } catch (error) {
    if (!uncertain(error)) throw error;
    // The response can be lost after commit. Only accept a new publication
    // whose Provenance names this exact draft revision. Never replay the POST.
    const current = await publishedRevision(page, draft).catch(() => undefined);
    if (current) return current;
    throw error;
  }
}

function uncertain(error: unknown) {
  return !(error instanceof FhirError) || [408, 409, 412].includes(error.status) || error.status >= 500;
}

async function publishedRevision(page: Page, draft: Page) {
  const latest = compositionToPage(await fhir("GET", `Composition/${page.id}`));
  if (!latest.versionId || latest.versionId === page.versionId || !draft.versionId) return;
  const target = `Composition/${page.id}/_history/${latest.versionId}`;
  const source = `Composition/${draft.id}/_history/${draft.versionId}`;
  const records = await searchAll("Provenance?target=" + target);
  if (records.some(r => r.target?.some((t: any) => t.reference === target) &&
    r.entity?.some((e: any) => e.role === "source" && e.what?.reference === source))) return latest;
}

export async function discardDraft(draft: Page) {
  if (!draft.versionId || !draft.draftOf) throw new Error("Cannot discard an unversioned or unidentified draft.");
  try {
    await fhir("DELETE", `Composition/${draft.id}`, undefined, { "if-match": `W/"${draft.versionId}"` });
  } catch (error) {
    if (!uncertain(error) && !(error instanceof FhirError && error.status === 404)) throw error;
    // No live draft is the requested result. An unavailable read proves nothing.
    if (await getDraft(draft.draftOf).catch(() => draft)) throw error;
  }
}

/** The page's content as the editor shows it: a title and one Markdown text. */
export const toText = (c: PageContent) => sectionsToMarkdown(c.sections);
export const fromText = (page: Page, title: string, markdown: string): PageContent => ({ ...contentOf(page), title: title.trim() || page.title, ...structuredContent(markdown) });
