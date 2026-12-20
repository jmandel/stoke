import { expect, test } from "bun:test";
import type { TransactionSQL } from "bun";
import { SDC } from "../../forms/sdc";
import type { Questionnaire, QuestionnaireResponse } from "../../forms/model";
import { validatedPageItems } from "./pageResponse";

test("C4/H8 page submissions use the actor for visibility and persist rebuilt answers", async () => {
  const tx = (async (_query: unknown, actor: string) => {
    expect(actor).toBe("Practitioner/a");
    return [{ body: JSON.stringify({ resourceType: "Practitioner", id: "a", name: [{ family: "Lee" }] }) }];
  }) as unknown as TransactionSQL;
  const q: Questionnaire = {
    resourceType: "Questionnaire", status: "active",
    item: [
      { linkId: "x", type: "string", text: "Answer", required: true,
        extension: [{ url: SDC.enableWhenExpression, valueExpression: { expression: "%user.exists()" } }] },
      { linkId: "name", type: "string",
        extension: [{ url: SDC.calculatedExpression, valueExpression: { expression: "%user.name.family" } }] },
    ],
  };
  const submit = (status: QuestionnaireResponse["status"], item?: QuestionnaireResponse["item"]) =>
    validatedPageItems(tx, "Practitioner/a", q, { resourceType: "QuestionnaireResponse", status, item });
  await expect(submit("completed")).rejects.toThrow(/required/);
  await expect(submit("amended", [{ linkId: "rogue" }])).rejects.toThrow(/rogue/);
  const name = { linkId: "name", answer: [{ valueString: "Lee" }] };
  expect(await submit("in-progress")).toEqual([name]);
  const answer = [{ valueString: "ok" }];
  expect(await submit("completed", [
    { linkId: "x", text: "fake", answer }, { linkId: "name", answer: [{ valueString: "fake" }] },
  ])).toEqual([{ linkId: "x", text: "Answer", answer }, name]);
});
