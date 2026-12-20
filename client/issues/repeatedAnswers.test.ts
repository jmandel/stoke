import { SDC, ExprError } from "../../src/forms/sdc";
import { expect, test } from "bun:test";
import { emptyState, populateState, buildItems, stateFromResponse, type Questionnaire } from "../../src/forms/model";
import { reconcileCalculated, tryCalculation, removeAnswer } from "./repeatedAnswers";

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


const calculated = (expression: string) => [{ url: SDC.calculatedExpression, valueExpression: { expression } }];
const values = (...strings: string[]) => strings.map(valueString => ({ valueString }));

test("calculated parent reorder, insertion and removal move each child and group once", () => {
  const q: Questionnaire = { resourceType: "Questionnaire", status: "active", item: [
    { linkId: "source", type: "string", repeats: true },
    { linkId: "parent", type: "string", repeats: true,
      extension: calculated("item.where(linkId='source').answer.value"),
      item: [{ linkId: "child", type: "string" }] },
  ] };
  const source = values("B", "new", "A", "A");
  const result = reconcileCalculated(q, { answers: {
    source, parent: values("A", "A", "removed", "B"),
    "parent#0/child": values("first"), "parent#1/child": values("second"),
    "parent#2/child": values("stale"), "parent#3/child": values("last"),
  }, groups: { "parent#2/group": 3, "parent#3/group": 2 } }, {});
  expect(result).toEqual({ answers: {
    source, parent: source, "parent#0/child": values("last"),
    "parent#2/child": values("first"), "parent#3/child": values("second"),
  }, groups: { "parent#0/group": 2 } });
  const cleared = reconcileCalculated(q, { ...result, answers: { ...result.answers, source: [] } }, {});
  expect(cleared).toEqual({ answers: { source: [] }, groups: {} });
});

test("failed initialization and edits keep the previous state and a successful calculation clears the error", () => {
  const q: Questionnaire = { resourceType: "Questionnaire", status: "active", item: [
    { linkId: "x", type: "integer", extension: calculated("iif(item.where(linkId='x').answer.value.exists(), {}, 1)") },
  ] };
  const initial = tryCalculation(emptyState(), () => populateState(q, {}));
  expect(initial.calculationError).toContain("converge");
  expect(initial.state).toEqual(emptyState());
  const previous = { answers: { name: values("original") }, groups: {} };
  const edit = tryCalculation(previous, () => reconcileCalculated(q, emptyState(), {}));
  expect(edit.state).toBe(previous);
  expect(edit.calculationError).toContain("converge");
  expect(tryCalculation(previous, () => { throw new ExprError("too costly", ""); }).calculationError).toBe("too costly");
  expect(tryCalculation(edit.state, () => emptyState()).calculationError).toBe("");
});
