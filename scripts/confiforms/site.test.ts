import { expect, test } from "bun:test";
import { siteResource } from "./site";

const sample = {
  resourceType: "QuestionnaireResponse",
  id: "cfm-answer",
  questionnaire: "https://example.org/forms/1|v1",
  subject: { reference: "Composition/cf-123" },
  status: "completed",
  authored: "2025-01-01",
  identifier: { system: "https://example.org/collection", value: "source-id" },
  author: { identifier: { value: "source-account" } },
  item: [
    {
      linkId: "description",
      answer: [{ valueString: "Contact Jane (jane@example.org), +1 (123) 456-7890. Agenda 2026-12-01" }],
    },
    { linkId: "additionalemails", answer: [{ valueString: "undeliverable" }] },
    { linkId: "lastupdated", answer: [{ valueString: "internal" }] },
    { linkId: "owner", answer: [{ valueReference: { display: "account" } }] },
    { linkId: "files", answer: [{ valueAttachment: { title: "private.pdf", contentType: "application/pdf" } }] },
    { linkId: "topics", answer: [{ valueCoding: { code: "1", display: "Policy" } }, { valueCoding: { code: "2" } }] },
    {
      linkId: "QAexception",
      answer: [{ valueString: '<values><value user="account">Okay</value></values> <user>account</user>' }],
    },
    { linkId: "Meeting", answer: [{ valueUri: "https://example.org/join?pwd=secret" }] },
    {
      linkId: "meetingURL",
      answer: [{ valueString: "https://example.org/wiki/approved+2025-01-01?timestamp=1234567890123#ref-1234567890" }],
    },
    {
      linkId: "notes",
      answer: [{ valueString: "Meet at https://meet.google.com/abc-1234, then email a%40example.org" }],
    },
  ],
};
test("public import retains the form, page, repeat order and prose without contact, account and access details", () => {
  const r = siteResource(sample, "stoke", ["lastupdated"]);
  expect(r.identifier).toEqual({ system: sample.identifier.system, value: sample.id });
  expect(r.author).toBeUndefined();
  expect(r.subject).toEqual(sample.subject);
  expect(r.questionnaire).toEqual(sample.questionnaire);
  expect(r.item).toHaveLength(sample.item.length);
  expect(r.item[0].answer[0].valueString).toBe("Contact Jane (REDACTED), REDACTED. Agenda 2026-12-01");
  expect(r.item[5]).toEqual(sample.item[5]);
  expect(r.item[8]).toEqual(sample.item[8]);
  expect(JSON.stringify(r)).not.toMatch(/account|source-id|undeliverable|internal|private.pdf|secret|%40|meet.google/);
  expect(siteResource(r, "stoke", ["lastupdated"])).toEqual(r);
  expect(siteResource(sample, "woodear", ["lastupdated"])).toBe(sample);
  expect(JSON.stringify(sample)).toContain("jane@example.org");
});
test("preserve empty responses and original questionnaire choices and version", () => {
  const { item, ...blank } = sample;
  expect(siteResource(blank, "stoke").item).toBeUndefined();
  const q = {
    resourceType: "Questionnaire",
    url: "https://example.org/form",
    version: "1",
    title: "Project",
    item: [
      {
        linkId: "answer",
        type: "open-choice",
        text: "Choose",
        answerOption: [{ valueCoding: { code: "2", display: "Other" } }],
        item: [{ type: "display", text: "Email test@example.org" }],
      },
    ],
  };
  const out = siteResource(q, "stoke");
  expect(out.item[0].item[0].text).toBe("Email REDACTED");
  expect(out.item[0].answerOption).toEqual(q.item[0].answerOption);
  expect(out.version).toBe(q.version);
});
