import { expect, test } from "bun:test";
import { compositionToPage, markdownToSections, pageComposition, sectionsToMarkdown } from "./model";
import { fencedBlocks } from "./fences";
import { loadPageForm, pageFormBlock, parsePageFormBlock, selectedAnswer, type PageFormBlock } from "./pageForm";
import { canonicalOf, type Questionnaire, type QuestionnaireResponse } from "../forms/model";
import { collectionExtension, collectionResource } from "../forms/collection";

const q: Questionnaire = {
  resourceType: "Questionnaire",
  id: "q1",
  url: "https://test/q",
  version: "1",
  status: "retired",
};
const second = { ...q, id: "q2", version: "2" };
const collection = collectionResource({
  id: "january",
  home: "event",
  title: "January",
  questionnaire: canonicalOf(second),
  submit: "disabled",
  amend: "disabled",
  visibility: "readers",
  status: "closed",
});
const block: PageFormBlock = { response: "QuestionnaireResponse/r1", view: "answer" };
const series: PageFormBlock = { collection: "Basic/january", view: "table", columns: ["b", "a"] };
const response: QuestionnaireResponse = {
  resourceType: "QuestionnaireResponse",
  id: "r1",
  status: "completed",
  questionnaire: canonicalOf(q),
  extension: [collectionExtension("january")],
};
const latest = { ...response, id: "r2", questionnaire: canonicalOf(second) };
function io(rows = [response], forms = [q, second], calls: string[] = []) {
  return {
    read: async (path: string) => {
      calls.push(path);
      if (path === series.collection) return collection;
      if (path === block.response) return rows[0];
      throw Error(path);
    },
    all: async (path: string) => {
      calls.push(path);
      const [type, query] = path.split("?");
      const params = new URLSearchParams(query);
      if (type === "Questionnaire") {
        expect(params.get("url")).toBe(q.url!);
        return forms.filter((f) => f.version === params.get("version"));
      }
      expect(type).toBe("QuestionnaireResponse");
      expect(params.get("collection")).toBe(series.collection!);
      expect(params.has("questionnaire")).toBeFalse();
      expect(params.get("status")).toBe("completed,amended");
      return rows;
    },
  };
}

test("Composition round trip keeps exact references and ignores examples", () => {
  const example = "~~~~markdown\n" + pageFormBlock(block) + "\n~~~~";
  const body = ["## Request", pageFormBlock(block), example, pageFormBlock(series)].join("\n\n");
  const resource = pageComposition({
    id: "request",
    space: "test",
    title: "Request",
    sections: markdownToSections(body),
  });
  const source = sectionsToMarkdown(compositionToPage(resource).sections);
  expect(fencedBlocks(source, "page-form", parsePageFormBlock).map((b) => b.value)).toEqual([block, series]);
});

test("placements keep only presentation and a single typed reference", () => {
  for (const bad of [
    { ...block, form: "q" },
    { ...block, canonical: q.url },
    { ...block, collection: series.collection },
    { ...block, view: "table" },
    { ...block, response: "r1" },
    { ...block, response: "QuestionnaireResponse/.." },
    { ...series, collection: "Basic/a?foo" },
    { ...series, collection: "https://test/Basic/a" },
    { ...series, preferred: block.response },
    { ...series, view: "answer", preferred: "r1" },
    { ...series, columns: "x" },
  ])
    expect(parsePageFormBlock("```page-form\n" + JSON.stringify(bad) + "\n```")).toBeUndefined();
});

test("direct placements resolve the version answered without requesting other responses", async () => {
  const calls: string[] = [];
  const loaded = await loadPageForm(block, io([response, latest], [q], calls));
  expect(loaded.responses).toEqual([response]);
  expect(loaded.q).toEqual(q);
  expect(calls.some((p) => p.startsWith("QuestionnaireResponse?"))).toBeFalse();
  for (const bad of [{ id: "r2" }, { questionnaire: q.url }, { extension: [] }, { status: "in-progress" as const }])
    await expect(loadPageForm(block, io([{ ...response, ...bad }]))).rejects.toThrow();
});

test("a collection includes earlier versions but never a different collection or missing version", async () => {
  const rows = [response, latest];
  const loaded = await loadPageForm(series, io(rows));
  expect(loaded.responses).toEqual(rows);
  expect(loaded.versions.get(canonicalOf(q))).toEqual(q);
  expect(loaded.q).toEqual(second);
  for (const invalid of [[second], [q, q, second]])
    await expect(loadPageForm(series, io(rows, invalid))).rejects.toThrow("ambiguous");
  await expect(loadPageForm(series, io([{ ...response, extension: [collectionExtension("may")] }]))).rejects.toThrow();
});

test("unavailable and registration views never search for answers", async () => {
  const calls: string[] = [];
  const client = io([], [second], calls);
  await expect(loadPageForm({ ...series, view: "unavailable" }, client)).rejects.toThrow();
  expect(calls).toHaveLength(0);
  for (const view of ["definition", "register", "inline"] as const) await loadPageForm({ ...series, view }, client);
  expect(calls.some((p) => p.startsWith("QuestionnaireResponse"))).toBeFalse();
});

test("only the reviewed preferred response or a sole unambiguous response is current", () => {
  const answer: PageFormBlock = { ...series, view: "answer" };
  const preferred = { ...answer, preferred: block.response };
  expect(selectedAnswer(answer, [response])).toBe(response);
  expect(selectedAnswer(answer, [response, latest])).toBeUndefined();
  expect(selectedAnswer(preferred, [latest, response])).toBe(response);
  expect(selectedAnswer(preferred, [latest])).toBeUndefined();
});
