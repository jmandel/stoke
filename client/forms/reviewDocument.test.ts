import { test, expect } from "bun:test";
import { reviewDocument } from "./reviewDocument";
import type { QuestionnaireResponse, Questionnaire } from "../../src/forms/model";

const q: Questionnaire = {
  resourceType: "Questionnaire",
  status: "active",
  item: [
    { linkId: "first", type: "string" },
    { linkId: "last", type: "string" },
  ],
};
function answer(first: string, last: string): QuestionnaireResponse {
  return {
    resourceType: "QuestionnaireResponse",
    status: "in-progress",
    item: [first, last].flatMap((valueString, i) =>
      valueString ? [{ linkId: i === 0 ? "first" : "last", answer: [{ valueString }] }] : [],
    ),
  };
}
test("shared entries preserve separate edits and deliberate blanks", () => {
  const merge = reviewDocument(
    q,
    answer("original", "original"),
    answer("", "original"),
    answer("original", "other"),
  );
  expect(merge.conflicts).toHaveLength(0);
  expect(merge.merged(new Map())).toEqual(answer("", "other"));
});
test("a second writer's changed answer requires an explicit choice", () => {
  const mine = answer("one", ""),
    latest = answer("two", "new");
  const merge = reviewDocument(q, answer("", ""), mine, latest);
  expect(merge.conflicts.map((c) => c.id)).toEqual(["first"]);
  expect(() => merge.merged(new Map())).toThrow();
  expect(merge.merged(new Map([["first", "mine"]]))).toEqual(answer("one", "new"));
  expect(merge.merged(new Map([["first", "theirs"]]))).toEqual(latest);
});
