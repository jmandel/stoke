import { expect, test } from "bun:test";
import { reviewHash, type Review } from "../src/port/communityOrganizations";
import { routeCandidates } from "./community-route-evidence";

function fixture() {
  const unit = { id: "unit-a", home: "A", name: "Unit A", kind: "workgroup", routes: [{ tracker: "FHIR", code: "a" }] };
  const review: Review = { units: [unit], version: "1", reviewer: "Fixture", reason: "Test" };
  const pin = { key: "FHIR-1", code: "former", docSHA256: "a".repeat(64), specification: ["core"], assignmentEvent: "23" };
  const witness = { page: "42", version: 1, hash: "b".repeat(64), witnesses: ["Test evidence"] };
  const clause = { label: "Exact artifact", specification: "core", artifact: "core-item" };
  const rule = { former: pin.code, targetCode: "a", targetUnit: unit.id, targetUnitSHA256: reviewHash(unit),
    afterDay: "2026-01-15", clauses: [clause] };
  const item = { key: pin.key, docSHA256: pin.docSHA256, specification: ["core"], current: ["former"],
    relatedArtifacts: ["core-item"], lastAssignment: { id: "23", at: "2025-05-03", previous: "x", next: "former" } };
  const peer = { key: "FHIR-2", specification: ["core"], relatedArtifacts: ["core-item"], current: ["a"],
    transfer: { id: "30", at: "2026-03-01", previous: pin.code, next: "a" } };
  const source: Parameters<typeof routeCandidates>[2] = {
    inventorySHA256: "c".repeat(64), reviewSHA256: "d".repeat(64), governance: { joint: witness, continued: witness, approval: witness },
    transferRule: rule, cases: [item], peers: [peer],
  };
  const run = () => routeCandidates([pin], review, source)[0];
  return { review, source, pin, item, peer, run };
}

test("only exact project scope and a consistent independent cohort support a review proposal", () => {
  const { source, item, run } = fixture();
  expect(run()).toEqual({ key: "FHIR-1", proposedUnit: "unit-a", clause: "Exact artifact", peerCount: 1,
    example: { key: "FHIR-2", event: "30" } });
  expect(run()).not.toHaveProperty("reviewer");
  item.relatedArtifacts = [];
  expect(run()).toHaveProperty("hold");
  item.relatedArtifacts = ["core-item", "also-other"];
  expect(run()).toHaveProperty("hold");
  item.relatedArtifacts = ["core-item"];
  source.transferRule.clauses.push({ label: "Overlapping", specification: "core" });
  expect(run()).toHaveProperty("hold");
});

test("disagreement, later changes, labels and absent comparison rows require abstention", () => {
  for (const change of [
    ({ source }: ReturnType<typeof fixture>) => { source.peers = []; },
    ({ peer }: ReturnType<typeof fixture>) => { peer.current = ["b"]; },
    ({ peer }: ReturnType<typeof fixture>) => { peer.transfer.next = "b"; },
    ({ item }: ReturnType<typeof fixture>) => { item.lastAssignment.at = "2026-01-15"; },
    ({ pin, item }: ReturnType<typeof fixture>) => { pin.code = "director"; item.current = [pin.code]; },
  ]) {
    const f = fixture();
    change(f);
    expect(f.run()).toHaveProperty("hold");
  }
});

test("stale pins, reused subjects, missing testimony or a changed destination abort the review", () => {
  for (const change of [
    ({ item }: ReturnType<typeof fixture>) => { item.docSHA256 = "b".repeat(64); },
    ({ item }: ReturnType<typeof fixture>) => { item.lastAssignment.id = "456"; },
    ({ source }: ReturnType<typeof fixture>) => { delete source.governance.joint; },
    ({ source, peer }: ReturnType<typeof fixture>) => { source.peers.push(peer); },
    ({ peer, item }: ReturnType<typeof fixture>) => { peer.key = item.key; },
    ({ review }: ReturnType<typeof fixture>) => { review.units[0].routes[0].tracker = "CDA"; },
  ]) {
    const f = fixture();
    change(f);
    expect(f.run).toThrow();
  }
});
