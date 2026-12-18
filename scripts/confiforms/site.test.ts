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

test("public import scrubs tel: valueUri answers and QuestionnaireResponse.extension payloads", () => {
  const qr = {
    ...sample,
    extension: [
      { url: "https://stoke.exe.xyz/fhir/StructureDefinition/collection", valueReference: { reference: "Basic/col-1" } },
      { url: "urn:ext:note", valueString: "Email leak@example.org or join zoom.us/j/12345" },
      { url: "urn:ext:phone", valueUri: "tel:+15551234567" },
      { url: "urn:ext:cp", valueContactPoint: { system: "email", value: "secret@example.org" } },
      {
        url: "urn:ext:nested",
        extension: [
          { url: "who", valueReference: { reference: "Practitioner/p1", display: "alice@example.org", identifier: { value: "raw-id" } } },
        ],
      },
    ],
    item: [
      { linkId: "dial", answer: [{ valueUri: "tel:+15559876543" }] },
      { linkId: "bareZoom", answer: [{ valueString: "Join zoom.us/j/999 or //zoom.us/j/888" }] },
    ],
  };
  const r = siteResource(qr, "stoke");
  expect(r.item[0].answer[0]).toEqual({ valueString: "REDACTED" });
  expect(r.item[1].answer[0].valueString).toBe("Join REDACTED or REDACTED");
  expect(r.extension[0]).toEqual({
    url: "https://stoke.exe.xyz/fhir/StructureDefinition/collection",
    valueReference: { reference: "Basic/col-1" },
  });
  expect(r.extension[1]).toEqual({ url: "urn:ext:note", valueString: "Email REDACTED or join REDACTED" });
  expect(r.extension[2]).toEqual({ url: "urn:ext:phone", valueString: "REDACTED" });
  expect(r.extension[3]).toEqual({ url: "urn:ext:cp", valueContactPoint: { system: "email", value: "REDACTED" } });
  expect(r.extension[4].extension[0]).toEqual({
    url: "who",
    valueReference: { reference: "Practitioner/p1", display: "REDACTED" },
  });
  expect(JSON.stringify(r)).not.toMatch(/tel:|5559876543|5551234567|leak@example|secret@example|alice@example|raw-id|zoom\.us/);
});
