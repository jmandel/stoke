import { expect, test } from "bun:test";
import { buildItems, stateFromResponse, type Questionnaire } from "../../src/forms/model";
import { removeAnswer } from "./repeatedAnswers";

test("removing a parent moves all surviving nested answers and group counts together", () => {
  const q: Questionnaire = { resourceType: "Questionnaire", status: "active", item: [{
    linkId: "parent", type: "string", repeats: true, item: [{
      linkId: "details", type: "group", repeats: true, item: [{ linkId: "child", type: "string" }],
    }],
  }] };
  const parents = ["A", "B", "C"].map((valueString, i) => ({
    valueString,
    item: Array.from({ length: i + 1 }, (_, j) => ({
      linkId: "details", item: [{ linkId: "child", answer: [{ valueString: valueString + j }] }],
    })),
  }));
  const state = stateFromResponse(q, {
    resourceType: "QuestionnaireResponse", status: "completed", item: [{ linkId: "parent", answer: parents }],
  });
  for (const index of [0, 1, 2]) {
    const result = removeAnswer(state, "parent", index);
    const item = [{ linkId: "parent", answer: parents.filter((_, i) => i !== index) }];
    expect(buildItems(q, result)).toEqual(item);
    expect(result).toEqual(stateFromResponse(q, { resourceType: "QuestionnaireResponse", status: "completed", item }));
  }
});
