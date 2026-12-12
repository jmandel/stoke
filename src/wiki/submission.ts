import { NS } from "../model";
import { isDraft, isPageResource, pageTypeOf } from "./model";

const system = NS + "/CodeSystem/task-input";
const code = "submitted-page";
export type SubmittedPage = { id: string; version: string; uri: string };
const segment = "(?!\\.{1,2}(?:/|$))[A-Za-z0-9.-]{1,64}";
const path = new RegExp("^Composition/(" + segment + ")/_history/(" + segment + ")$");

export function parseSubmittedPage(uri: unknown): SubmittedPage | undefined {
  if (typeof uri !== "string") return;
  const match = uri.match(path);
  if (match) return { uri, id: match[1], version: match[2] };
}

// Task.focus remains searchable by page. An ordinary Reference loses the
// history suffix on HAPI, so retain the exact relative URI as a typed input.
export function pageInputs(page: SubmittedPage) {
  return {
    focus: { reference: "Composition/" + page.id },
    input: [{ type: { coding: [{ system, code }], text: "Submitted page version" }, valueUri: page.uri }],
  };
}
function inputs(task: any) {
  return (task?.input ?? []).filter((x: any) => x.type?.coding?.some((c: any) => c.system === system && c.code === code));
}
export function submittedPage(task: any) {
  return parseSubmittedPage(inputs(task)[0]?.valueUri);
}
export function isSubmittedVersion(c: any, page: SubmittedPage) {
  return (
    c?.id === page.id &&
    c.meta?.versionId === page.version &&
    isPageResource(c) &&
    pageTypeOf(c) === "wiki-page" &&
    !isDraft(c) &&
    ["final", "amended"].includes(c.status)
  );
}

/** Resolve the historical title once on create. Every edit must retain that submission. */
export async function submissionError(next: any, previous: any, read: (uri: string) => Promise<any>) {
  const items = inputs(next),
    before = submittedPage(previous);
  if (!items.length && !before) return;
  const page = submittedPage(next);
  if (items.length !== 1 || !page || next.focus?.reference !== "Composition/" + page.id)
    return "A submission needs one published page version and its matching Task.focus.";
  if (previous && page.uri !== before?.uri) return "Create a new issue to submit another version.";
  if (previous) {
    next.focus.display = previous.focus.display;
    return;
  }
  const c = await read(page.uri);
  if (!isSubmittedVersion(c, page)) return "Choose a published wiki page version.";
  next.focus.display = c.title;
}
