import { expect, test } from "bun:test";
import { inventory, prepareUnits, reviewHash } from "../src/port/communityOrganizations";
import { routeFacts } from "./community-route-review";

function fixture() {
  const updated = "2026-01-02T00:00:00Z";
  const key = "FHIR-42", jiraId = "123", code = "director";
  const history = { id: "456", created: updated, items: [
    { field: "Work Group", to: code, toString: "HL7 Director" }, { field: "Status", to: "1", toString: "Triaged" },
  ] };
  const doc = { key, project: "FHIR", work_group: [code], updated_at: updated,
    status: "Triaged", changelog: { histories: [history] } };
  const raw = { key, id: jiraId, fields: { project: { key: "FHIR" }, updated,
    customfield_11400: [code], status: { name: doc.status }, comment: { startAt: 0, total: 0, comments: [] } },
    changelog: { startAt: 0, total: 1, histories: [history] } };
  const row = prepareUnits(inventory([], [])).issue(doc, jiraId);
  const receipt = { key: row.subject, scope: "public", version: 1, sha256: "a".repeat(64) };
  return { row, source: { doc, raw }, receipt };
}

test("route inventory identifies decisions still needed without assigning or exposing issue content", () => {
  const { row, source, receipt } = fixture();
  const facts = routeFacts(row, source, receipt);
  expect(facts).toMatchObject({ key: row.key, jiraId: row.jiraId, state: "triaged", code: "director",
    rawSHA256: reviewHash(source.raw), docSHA256: reviewHash(source.doc), headSHA256: receipt.sha256,
    statusEvent: "456", assignmentEvent: "456" });
  for (const property of ["decisionReference", "unit", "reviewer", "raw", "doc"]) expect(facts).not.toHaveProperty(property);
  expect(() => routeFacts(row, source, { ...receipt, scope: "restricted" })).toThrow();
  Object.assign(source.raw.fields, { security: { id: "1" } });
  expect(() => routeFacts(row, source, receipt)).toThrow("source-identity");
});

test("attachment hold includes source ID, size and event, never a proposed file or a fetch URL", () => {
  const { row, source } = fixture();
  const file = { id: "11", size: 33, filename: "file.txt", created: row.updated, mimeType: "text/plain" };
  Object.assign(source.raw.fields, { attachment: [{ ...file, content: "https://example.invalid" }] });
  source.doc.changelog.histories[0].items[0].field = "Attachment";
  const held = { subject: row.subject, jiraId: row.jiraId!, hold: "attachment-review", source: reviewHash(source) };
  const facts = routeFacts(row, source, held);
  expect(facts).toMatchObject({ events: ["456"], files: [file], hold: "attachment-review" });
  expect(JSON.stringify(facts)).not.toContain("example.invalid");
  expect(() => routeFacts(row, source, { ...held, source: "b".repeat(64) })).toThrow("Changed attachment");
});
