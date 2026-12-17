import { test, expect } from "bun:test";
import { NS } from "../../src/model";
import {
  compositionToPage,
  pageComposition,
  sectionsToMarkdown,
  EXT_PAGE,
} from "../../src/wiki/model";
import {
  dataOn,
  editorMarkdown,
  restoreAnswers,
} from "../../src/wiki/structured";
import { pageFormBlock } from "../../src/wiki/pageForm";
import {
  histories,
  historicalPage,
  finishHistory,
  hasHistory,
} from "./history";
import type { ApprovedForms } from "./package";

const q = {
  id: "project",
  resourceType: "Questionnaire",
  url: NS + "/Questionnaire/cfm-project-scope-statement",
  version: "1",
  item: [{ linkId: "projectid", text: "Project ID", type: "string" }],
};
const log = { ...q, id: "log", url: q.url + "-history" };
function save(id: string, day: string, number: string) {
  return {
    id,
    resourceType: "QuestionnaireResponse",
    identifier: { system: "old" },
    item: [
      { linkId: "modifydate", answer: [{ valueDateTime: day + "T00:00:00Z" }] },
      { linkId: "projectid", answer: [{ valueString: number }] },
    ],
  };
}
const collection = "Basic/previous";
const page = pageComposition({
  id: "cf-5",
  title: "Current title",
  space: "PS",
  sections: [
    {
      markdown:
        "Introduction\n\n" +
        pageFormBlock({ view: "history", collection }) +
        "\n\nAfter",
    },
  ],
});
const pkg = {
  site: "stoke",
  collections: [
    {
      storage: 5,
      form: "log",
      collection: "previous",
      system: "old",
      pages: [5],
      scope: "public",
    },
    {
      storage: 5,
      form: "project",
      document: { title: "Current title" },
      scope: "public",
    },
  ],
  resources: [
    save("c", "2021-02-01", "different"),
    save("a", "2020-02-01", "first"),
    save("b", "2020-02-02", "first"),
  ].map((resource) => ({ resource, scope: "public" })),
} as ApprovedForms;

test("page history uses the source page, retains repeated saves and sorts by the original time", () => {
  const expected = new Map(
    [q, log].map((resource) => [
      "Questionnaire/" + resource.id,
      { resource, scope: "public" },
    ])
  );
  const history = histories(pkg, expected).get("Composition/cf-5")!;
  expect(history.saves.map((s) => s.id)).toEqual(["a", "b", "c"]);
  const head = finishHistory(page, history);
  expect(hasHistory(head, history)).toBe(true);
  const text = sectionsToMarkdown(compositionToPage(head).sections);
  expect(text).not.toContain("page-form");
  expect(text).toContain("Introduction");
  expect(text).toContain("After");
  const changed = structuredClone(pkg);
  changed.resources[0].resource.item.push({
    linkId: "unmapped",
    answer: [{ valueString: "don't lose me" }],
  });
  expect(() => histories(changed, expected)).toThrow("Review field");
});

test("restoring a form save preserves the live draft's context and title", () => {
  const earlier = historicalPage(page, q, save("a", "2020-02-01", "first"));
  expect(earlier.author[0].reference).toBeUndefined();
  expect(
    earlier.extension.find((e: any) => e.url === EXT_PAGE.formSave)
      .valueReference.reference
  ).toBe("QuestionnaireResponse/a");
  expect(earlier.date).toBe("2020-02-01T00:00:00Z");
  expect(dataOn(earlier)?.qr.questionnaire).toBe(q.url + "|1");
  const later = historicalPage(page, q, save("b", "2021-02-01", "later"));
  const draft = {
    title: "New title",
    markdown:
      "Intro\n\n" + editorMarkdown(compositionToPage(later)) + "\n\nNotes\n",
  };
  const restored = restoreAnswers(compositionToPage(earlier), draft);
  expect(restored.title).toBe("New title");
  expect(editorMarkdown(restored)).toBe(
    draft.markdown.replace("later", "first")
  );
  expect(() =>
    restoreAnswers(compositionToPage(earlier), {
      ...draft,
      markdown: "Freeform",
    })
  ).toThrow("same form");
});
