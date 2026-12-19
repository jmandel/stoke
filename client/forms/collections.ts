import { scheduleOn } from "../../src/connectathon/schedule";
import { pageTemplateId } from "./pageDirectory";
import { ApiError, all, read, write } from "../api";
import {
  collectionOf,
  isSharedDocument,
  documentCollectionSystem,
  collectionResource,
  effectiveStatus,
  responseCollection,
  type Collection,
} from "../../src/forms/collection";
import { canonicalOf, type Questionnaire, type QuestionnaireResponse } from "../../src/forms/model";
import { fencedBlocks } from "../../src/wiki/fences";
import { compositionToPage, sectionsToMarkdown } from "../../src/wiki/model";
import { pageFormAnchor, parsePageFormBlock, type PageFormBlock } from "../../src/wiki/pageForm";
import { sourceDocument } from "../../src/wiki/structured";
import { pageUrl } from "../../src/wiki/urls";
import { deepEqual } from "../../src/patch";

export const collectionPath = (id: string) => "/forms/collections/" + id;
export type Home = { id: string; title: string; space?: string; template?: string };
export const homeOf = (r: any): Home => ({ id: r.id, title: r.title, space: r.subject?.reference?.split("/")[1] });
export type CollectionRow = Omit<Collection, "status"> & {
  canonical: string;
  status: ReturnType<typeof effectiveStatus>;
  homeTitle: string;
  space: string;
  count: number;
  documents?: QuestionnaireResponse[];
  documentArchive?: boolean;
  historyPage?: boolean;
  event?: string;
  eventTitle?: string;
  singleDocument?: string;
};
export async function loadActions(id: string, signal: AbortSignal) {
  const result = await read("Basic/" + id + "/$allowed-actions", signal);
  const param = (name: string) => result.parameter?.find((p: any) => p.name === name);
  return {
    manage: param("manage")?.valueBoolean === true,
    submit: param("submit")?.valueBoolean === true,
    submitAfterSignIn: param("submitAfterSignIn")?.valueBoolean === true,
    amend: param("amend")?.valueBoolean === true,
    status: String(param("status")?.valueCode || ""),
    reason: param("reason")?.valueString as string | undefined,
  };
}
export async function loadCollection(id: string, signal: AbortSignal) {
  const raw = await read("Basic/" + id, signal);
  const c = collectionOf(raw);
  if (!c) throw Error("This link does not identify a form collection.");
  return { c, raw };
}
export async function loadHome(id: string, signal: AbortSignal) {
  const page = await read("Composition/" + id + "?_elements=title,subject,status,extension", signal);
  if (!["preliminary", "final", "amended"].includes(page.status)) throw Error("Choose a published home page.");
  return { ...homeOf(page), template: pageTemplateId(page) };
}
export async function loadVersions(canonical: string, signal: AbortSignal) {
  const records = await all<Questionnaire>(
    "Questionnaire?url=" + encodeURIComponent(canonical.split("|")[0]),
    signal,
  );
  return records
    .filter((q) => q.url === canonical.split("|")[0])
    .sort((a, b) => (b.version || "").localeCompare(a.version || "", undefined, { numeric: true }));
}
export function exactVersion(versions: Questionnaire[], canonical?: string) {
  const matches = versions.filter((q) => canonical && canonicalOf(q) === canonical);
  return matches.length === 1 ? matches[0] : undefined;
}
export const isDocumentCollection = (raw: any): boolean =>
  !!raw.identifier?.some((i: any) => i.system === documentCollectionSystem && i.value);
// A page's imported change log belongs to its own History tab. A pooled
// document archive has a home too, but no page as the subject of the Basic.
export const isPageHistory = (raw: any, c: Collection) =>
  isDocumentCollection(raw) && raw.subject?.reference === "Composition/" + c.home;
export const historyPath = (home: Home) => pageUrl(home) + "?activity=history";

export const newestResponse = (a: QuestionnaireResponse, b: QuestionnaireResponse) =>
  (b.authored || "").localeCompare(a.authored || "") || (a.id || "").localeCompare(b.id || "");

export async function loadRows({ id, ...c }: Collection, signal: AbortSignal, indexOnly = false) {
  const statuses = isSharedDocument(c) ? ["in-progress"] : ["completed", "amended"];
  const responses = await all<QuestionnaireResponse>(
    "QuestionnaireResponse?collection=Basic/" +
      id +
      "&status=" +
      statuses.join(",") +
      "&_total=none" +
      (indexOnly ? "&_count=500&_elements=extension,subject,author,authored,questionnaire,status" : "&_count=100"),
    signal,
  );
  if (responses.some((qr) => responseCollection(qr) !== id || !statuses.includes(qr.status)))
    throw Error("Some responses did not match the requested collection.");
  return responses.sort(newestResponse);
}

export async function loadCollections(
  signal: AbortSignal,
  home?: string,
  canonical?: string,
): Promise<CollectionRow[]> {
  // Follow each page of collections with only the titles and membership
  // references we need. Never download page bodies or answer items to count.
  const query = new URLSearchParams({
    code: "form-collection",
    _count: "500",
    _total: "none",
    _include: "Basic:collection-home",
    _revinclude: "QuestionnaireResponse:collection",
    _elements:
      "Basic.code,Basic.identifier,Basic.subject,Basic.extension,Composition.title,Composition.subject,QuestionnaireResponse.extension,QuestionnaireResponse.status" +
      (canonical ? ",QuestionnaireResponse.subject,QuestionnaireResponse.authored" : ""),
  });
  if (home) query.set("collection-home", "Composition/" + home);
  if (canonical) query.set("collection-questionnaire", canonical);
  const homes = new Map<string, Home>(),
    counts = new Map<string, number>(),
    openDocuments = new Map<string, string[]>(),
    documents = new Set<string>(),
    histories = new Set<string>(),
    events = new Map<string, string>(),
    responses = new Map<string, QuestionnaireResponse[]>();
  const list: Collection[] = [];
  for (const row of await all("Basic?" + query, signal)) {
    if (row.resourceType === "Composition") homes.set(row.id, homeOf(row));
    if (row.resourceType === "QuestionnaireResponse" && row.status === "in-progress") {
      const id = responseCollection(row);
      if (id && row.id) {
        if (!openDocuments.has(id)) openDocuments.set(id, []);
        openDocuments.get(id)!.push(row.id);
      }
    }
    if (row.resourceType === "QuestionnaireResponse" && ["completed", "amended"].includes(row.status)) {
      const id = responseCollection(row);
      if (id) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        if (canonical) {
          if (!responses.has(id)) responses.set(id, []);
          responses.get(id)!.push(row);
        }
      }
    }
    if (row.resourceType === "Basic") {
      const c = collectionOf(row);
      if (!c) throw Error("A collection has incomplete settings.");
      if (isDocumentCollection(row)) documents.add(c.id);
      if (isPageHistory(row, c)) histories.add(c.id);
      const schedule = scheduleOn(row);
      if (schedule) events.set(c.id, schedule.event);
      list.push(c);
    }
  }
  return list.map((c) => ({
    ...c,
    canonical: c.questionnaire,
    status: effectiveStatus(c),
    homeTitle: homes.get(c.home)?.title || "Home unavailable",
    space: homes.get(c.home)?.space || "",
    count: (isSharedDocument(c) ? openDocuments.get(c.id)?.length : counts.get(c.id)) ?? 0,
    singleDocument:
      isSharedDocument(c) && c.submit === "disabled" && openDocuments.get(c.id)?.length === 1
        ? openDocuments.get(c.id)![0]
        : undefined,
    documentArchive: documents.has(c.id),
    historyPage: histories.has(c.id),
    event: events.get(c.id),
    ...(canonical && documents.has(c.id) && !histories.has(c.id)
      ? { documents: (responses.get(c.id) ?? []).sort(newestResponse) }
      : {}),
  }));
}
// Schedule owners are capture pages. The event itself is a separate
// Composition, so resolve only the titles visible to this reader.
export async function directoryCollections(signal: AbortSignal, home?: string, canonical?: string) {
  const rows = await loadCollections(signal, home, canonical);
  const events = [...new Set(rows.flatMap((c) => (c.event ? [c.event] : [])))];
  const titles = new Map<string, string>();
  for (let i = 0; i < events.length; i += 50) {
    const query = "Composition?_elements=title&_count=50&_id=" + events.slice(i, i + 50).join(",");
    for (const page of await all(query, signal)) {
      if (page.resourceType === "Composition" && page.title) titles.set(page.id, page.title);
    }
  }
  for (const row of rows) if (row.event) row.eventTitle = titles.get(row.event);
  return rows;
}

const QUESTIONNAIRE_CATALOGUE_QUERY =
  "Questionnaire?_count=200&_sort=_id&_elements=url,meta,identifier,name,title,publisher,extension,status,version,useContext,date";

export interface FormsDirectoryPayload {
  collections?: CollectionRow[];
  forms?: Questionnaire[];
}

export async function loadFormsDirectory(
  signal: AbortSignal,
  opts: { home?: string; templates: "collections" | "all" | "only" },
): Promise<FormsDirectoryPayload> {
  const params = new URLSearchParams();
  if (opts.home) params.set("home", opts.home);
  params.set("templates", opts.templates);
  try {
    return await read<FormsDirectoryPayload>("Basic/$form-collections?" + params, signal);
  } catch (e) {
    if (!(e instanceof ApiError) || ![404, 405, 501].includes(e.status)) throw e;
  }
  if (opts.templates === "only") {
    return { forms: await all<Questionnaire>(QUESTIONNAIRE_CATALOGUE_QUERY, signal) };
  }
  const [collections, forms] = await Promise.all([
    directoryCollections(signal, opts.home || undefined),
    all<Questionnaire>(QUESTIONNAIRE_CATALOGUE_QUERY, signal),
  ]);
  return { collections, forms };
}

export async function saveCollection(c: Collection, raw?: any) {
  const resource = collectionResource(c);
  const path = "Basic/" + c.id;
  if (raw) {
    if (!raw.meta?.versionId) throw Error("Refresh this collection before making changes.");
    return write("PUT", path, { ...raw, ...resource }, { "If-Match": 'W/"' + raw.meta.versionId + '"' });
  }
  try {
    return await write("PUT", path, resource, { "If-None-Match": "*" });
  } catch (error: any) {
    if (![409, 412].includes(error.status)) throw error;
    const found = await read(path);
    const saved = collectionOf(found);
    if (!saved || !deepEqual(collectionResource(saved), resource))
      throw Error("This collection was already created with different settings. Review it before continuing.");
    return found;
  }
}
export function returnPage() {
  const back = new URLSearchParams(location.search).get("returnTo");
  return back && /^\/(pages|p)\//.test(back) && new URL(back, location.origin).origin === location.origin
    ? back
    : undefined;
}

type Placement = {
  to: string;
  title: string;
  view: PageFormBlock["view"] | "document";
  response?: string;
  columns?: string[];
};

// A page can own a document and display its separate history collection.
// Report each only when it belongs to the requested collection or response.
export function placementRows(raw: any, id: string, ids: ReadonlySet<string>): Placement[] {
  const page = compositionToPage(raw);
  const url = pageUrl(page);
  const source = sourceDocument(raw);
  const rows: Placement[] = [];
  if (source && ids.has(source)) rows.push({ to: url, title: page.title, view: "document", response: source });
  const counts = new Map<string, number>();
  for (const { value: block } of fencedBlocks(
    sectionsToMarkdown(page.sections),
    "page-form",
    parsePageFormBlock,
  )) {
    if (!(block.collection === "Basic/" + id || (block.response && ids.has(block.response)))) continue;
    const key = pageFormAnchor(block);
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    rows.push({
      to: url + "#" + pageFormAnchor(block, occurrence),
      title: page.title,
      view: block.view,
      columns: block.columns,
      response: block.response ?? block.preferred,
    });
  }
  return rows;
}
