import { collectionExtension, type Collection } from "./collection";
import { expect, test } from "bun:test";
import { canEditResponse } from "./responsePolicy";
import { EXT_FORM, pageSubmissionSystem, canonicalOf, type Questionnaire, type QuestionnaireResponse } from "./model";

const q: Questionnaire = {
  resourceType: "Questionnaire",
  id: "feedback",
  version: "1",
  url: "https://example.org/feedback",
  status: "active",
  extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/owner" } }],
};
const qr: QuestionnaireResponse = {
  resourceType: "QuestionnaireResponse",
  id: "feedback-one",
  questionnaire: canonicalOf(q),
  status: "completed",
  author: { reference: "Practitioner/alex" },
  subject: { reference: "Composition/page" },
  identifier: { system: pageSubmissionSystem, value: "one" },
};
test("page form editing requires the author and the exact active form version", () => {
  expect(canEditResponse(q, qr, "alex")).toBe(true);
  expect(canEditResponse(q, { ...qr, status: "amended" }, "alex")).toBe(true);
  expect(canEditResponse(q, qr, "owner")).toBe(false);
  expect(canEditResponse(q, qr)).toBe(false);
  expect(canEditResponse({ ...q, version: "2" }, qr, "alex")).toBe(false);
  expect(canEditResponse({ ...q, status: "retired" }, qr, "alex")).toBe(false);
  expect(canEditResponse({ ...q, extension: [...(q.extension || []), { url: EXT_FORM.workflow }] }, qr, "alex")).toBe(
    false,
  );
  expect(canEditResponse(q, { ...qr, id: "cfm-historical" }, "alex")).toBe(false);
  expect(canEditResponse({ ...q, id: "cfm-form" }, qr, "alex")).toBe(false);
});
test("an imported username cannot grant editing and an ordinary saved answer can resume", () => {
  expect(canEditResponse(q, { ...qr, author: { display: "alex" } }, "alex")).toBe(false);
  expect(canEditResponse(q, { ...qr, status: "in-progress", identifier: undefined }, "alex")).toBe(true);
});

test("the shared editor requires an exact reader-visible document and its pinned template", () => {
  const c: Collection = {
    id: "fc-document",
    title: "Plan",
    home: "page",
    questionnaire: canonicalOf(q),
    status: "open",
    submit: "disabled",
    amend: "editors",
    visibility: "readers",
  };
  const doc: QuestionnaireResponse = {
    ...qr,
    status: "in-progress",
    subject: undefined,
    extension: [collectionExtension(c.id)],
  };
  expect(canEditResponse(q, doc, "sam", c)).toBe(true);
  expect(canEditResponse({ ...q, status: "retired" }, doc, "sam", c)).toBe(true);
  expect(canEditResponse(q, doc, "sam")).toBe(false);
  expect(canEditResponse(q, doc, undefined, c)).toBe(false);
  expect(canEditResponse(q, doc, "sam", { ...c, visibility: "private" })).toBe(false);
  expect(canEditResponse(q, doc, "sam", { ...c, id: "fc-another" })).toBe(false);
  expect(canEditResponse(q, { ...doc, status: "completed" }, "sam", c)).toBe(false);
  expect(canEditResponse({ ...q, version: "2" }, doc, "sam", c)).toBe(false);
});
