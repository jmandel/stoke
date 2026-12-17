import { type Collection } from "../../src/forms/collection";
import { pageFormBlock } from "../../src/wiki/pageForm";
import { canonicalOf, formTitle, spaceOf, type Questionnaire, type QuestionnaireResponse } from "../../src/forms/model";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import type { Space } from "../../src/model";
import { restrictedResult } from "../../src/spaceAdmin";
import { all } from "../api";

type Spaces = Pick<Space, "id" | "restricted">[];

export function publicFormSpace(q: Questionnaire, spaces: Spaces) {
  const id = spaceOf(q);
  return !id || spaces.some((s) => s.id === id && !s.restricted);
}

export async function loadPageForms(signal: AbortSignal, spaces: Spaces, includeItems = false) {
  const restricted = new Set<string>();
  const rows = await all<Questionnaire>(
    "Questionnaire?status=active&_count=200&_elements=url,meta,identifier,name,title,description,publisher,extension,status,version,useContext"+(includeItems?",item":""),
    signal,
    (entry) => {
      if (entry.search?.extension?.some((e: any) => e.url === restrictedResult && e.valueBoolean === true))
        restricted.add(entry.resource.id);
    },
  );
  return rows.filter(isPageQuestionnaire).filter((q) => !restricted.has(q.id) && publicFormSpace(q, spaces));
}

export type PageFormChoice = Awaited<ReturnType<typeof loadPageForms>>[number];

// Limit both query length and the number of alternatives in each FHIR search.
// Count only the visible responses for the exact listed versions.
export async function formPopularity(forms: PageFormChoice[], signal: AbortSignal) {
  const counts = new Map(forms.map((q) => [canonicalOf(q), 0]));
  const batches: string[] = [];
  for (const canonical of counts.keys()) {
    const value = encodeURIComponent(canonical);
    const last = batches.at(-1);
    if (!last || last.length + value.length > 3500) batches.push(value);
    else batches[batches.length - 1] += "," + value;
  }
  for (const batch of batches) {
    const rows = await all<QuestionnaireResponse>(
      "QuestionnaireResponse?status=completed,amended&_elements=questionnaire,status&_count=500&questionnaire=" + batch,
      signal,
    );
    for (const { questionnaire, status } of rows) {
      if (questionnaire && counts.has(questionnaire) && (status === "completed" || status === "amended")) {
        counts.set(questionnaire, counts.get(questionnaire)! + 1);
      }
    }
  }
  return counts;
}

export function rankForms(forms: PageFormChoice[], counts?: Map<string, number>) {
  return forms
    .map((q) => ({ q, count: counts?.get(canonicalOf(q)) }))
    .sort(
      (a, b) =>
        (b.count ?? 0) - (a.count ?? 0) ||
        formTitle(a.q).localeCompare(formTitle(b.q)) ||
        b.q.version.localeCompare(a.q.version, undefined, { numeric: true }) ||
        a.q.id.localeCompare(b.q.id),
    );
}

// A reference may be shown in the same space or point at a public home.
// Unknown spaces are withheld until the workspace resolves their access.
export function canPlaceCollection(
  c: { status: string; space: string; visibility: string; count: number },
  destination: string,
  spaces: Spaces,
  single = false,
) {
  if (single && (c.visibility !== "readers" || !c.count)) return false;
  return c.status !== "archived" && spaces.some((s) => s.id === c.space && (!s.restricted || s.id === destination));
}

// Never persist a private submission ID in the page, even for a manager.
export function savedPlacement(response: string, collection?: Pick<Collection, "id" | "visibility">) {
  return collection?.visibility === "private"
    ? "[Open form collection](/forms/collections/" + collection.id + ")"
    : pageFormBlock({ response: "QuestionnaireResponse/" + response, view: "answer" });
}
