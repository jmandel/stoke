import type { Review, Proposal } from "./identityReview";
import { describe, expect, test } from "bun:test";
import { advance, evidenceKey, ReviewError, submission, validId } from "./identityReview";

const form = { canonical: "https://example.invalid/Questionnaire/review|1", system: "urn:review" };
const proposal: Proposal = {
  action: "merge-people",
  left: "Practitioner/a/_history/1",
  right: "Practitioner/b/_history/2",
  evidence: "Task/public/_history/3",
  reason: "Check an imported attribution.",
};
const review: Review = {
  id: "case-a",
  version: "4",
  status: "on-hold",
  amended: false,
  submissions: [proposal],
  notes: [],
};

describe("Signed steward review requests", () => {
  test("merge and split use distinct account roles and exact pinned versions", () => {
    for (const action of ["merge-people", "split-people"] as const) {
      const request = submission(form, { ...proposal, action });
      expect(request.path).toBe("Task/$request-identity-review");
      const qr = JSON.parse(request.body).parameter[0].resource;
      expect(qr.questionnaire).toBe(form.canonical);
      expect(qr.item[0].answer[0].valueCoding).toEqual({ system: form.system, code: action });
      const records = qr.item.slice(1, 4);
      expect(records.map((r: any) => r.linkId)).toEqual(
        action === "merge-people" ? ["retain", "retire", "evidence"] : ["source", "destination", "evidence"]
      );
      expect(records.map((r: any) => r.answer[0].valueReference.reference)).toEqual([
        proposal.left,
        proposal.right,
        proposal.evidence,
      ]);
    }
  });
  test("evidence or closure uses the reviewed version and a fresh idempotency key for each action", () => {
    const request = submission(form, { ...proposal, evidence: "Provenance/public/_history/7" }, review);
    expect(request.path).toBe("Task/case-a/$supply-evidence");
    expect(request.version).toBe("4");
    const more = advance(review, "More evidence");
    expect(more.path).toBe("Task/case-a/$request-evidence");
    expect(more.key).not.toBe(request.key);
    for (const outcome of ["rejected", "withdrawn"] as const) {
      const close = advance(review, " Reason ", outcome);
      expect(close.path).toBe("Task/case-a/$close-review");
      expect(close.version).toBe("4");
      expect(JSON.parse(close.body).parameter).toEqual([
        { name: "reason", valueString: "Reason" },
        { name: "outcome", valueCode: outcome },
      ]);
    }
    expect(() => advance(review, "   ")).toThrow(ReviewError);
  });
  test("rejects ambiguous account pairs, foreign references or missing versions", () => {
    expect(evidenceKey("  Provenance/p-1 ")).toBe("Provenance/p-1");
    for (const invalid of [
      "Task/..",
      "Task/.",
      "Task/%2f",
      "Task/local?x",
      "Practitioner/p",
      "https://example.invalid/Task/f",
    ]) {
      expect(evidenceKey(invalid)).toBe("");
      expect(validId(invalid)).toBe(false);
    }
    for (const invalid of [
      { right: "Practitioner/a/_history/3" },
      { right: "Practitioner/b" },
      { evidence: "Practitioner/c/_history/4" },
      { evidence: "Task/../_history/4" },
      { evidence: "Task/id/_history/0" },
      { reason: " " },
    ])
      expect(() => submission(form, { ...proposal, ...invalid })).toThrow(ReviewError);
  });
});
