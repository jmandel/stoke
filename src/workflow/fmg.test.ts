import { expect, test } from "bun:test";
import type { PrefillValues } from "../forms/model";
import type { Issue } from "../model";
import { responseFrom } from "../forms/model";
import { checkForm } from "../forms/tree";
import { basicToWorkflow, workflowToBasic, joinTracker } from "../model";
import { applyTransition } from "./engine";
import { FMG, fmgTracker } from "./fmg";
const tracker = joinTracker(fmgTracker, basicToWorkflow(workflowToBasic(FMG.workflow)), FMG.fieldSet);
const request = { summary: "Workflow test", sponsor: "Test sponsor" };
const approval = { motion: "Test motion and tally", decisiondate: "2026-10-14" };
function move(code: string, answers: PrefillValues, issue?: Issue) {
  const transition = tracker.transitions.find((t) => t.code === code)!;
  const q = FMG.forms.find((x) => x.url === transition.form)!;
  return applyTransition({
    tracker,
    transition,
    q,
    qr: responseFrom(q, answers),
    issue,
    ctx: {},
    now: "2026-10-14T10:00:00Z",
  });
}

test("FMG forms and submitted-page requirement survive the FHIR mapping", () => {
  expect(tracker.requiresPage).toBe(true);
  for (const form of FMG.forms) expect(checkForm(form)).toEqual([]);
});
test("proposal return requires a reason and closes just that submission", () => {
  const proposal = move("submit-proposal", request).issue;
  expect(proposal.type).toBe("ig-proposal");
  expect(move("return", {}, proposal).status).toBe(422);
  const returned = move("return", { changes: "Narrow the scope" }, proposal).issue;
  expect(returned.done).toBe(true);
  expect(returned.fields.changes).toEqual(["Narrow the scope"]);
  expect(move("approve", approval, returned).status).toBe(409);
  const revised = move("approve", approval, move("submit-proposal", request).issue).issue;
  expect(revised.status).toBe("approved");
  expect(move("refer", { tscreferral: "Agenda" }, revised).status).toBe(409);
});
test("publication approval can leave work open and preserves the motion through referral", () => {
  const publication = move("submit-publication", { ...request, publicationversion: "3" }).issue;
  expect(publication.type).toBe("publication-request");
  expect(move("conditional", approval, publication).status).toBe(422);
  const pending = move("conditional", { ...approval, conditions: "Link the exception" }, publication).issue;
  expect(pending.status).toBe("conditional");
  expect(pending.done).toBe(false);
  expect(move("refer", { tscreferral: "Agenda" }, pending).status).toBe(409);
  expect(move("complete-release", {}, pending).status).toBe(422);
  const confirmed = move("complete-release", { followupevidence: "Updated checklist" }, pending).issue;
  expect(confirmed.done).toBe(false);
  const referred = move("refer", { tscreferral: "Agenda" }, confirmed).issue;
  expect(referred.status).toBe("forwarded");
  expect(referred.fields.motion).toEqual([approval.motion]);
  expect(referred.fields.sponsor).toEqual([request.sponsor]);
  expect(referred.fields.followupevidence).toEqual(["Updated checklist"]);
});

test("a TSC referral reopens work, a failed decision cannot publish and the server checks the deadline", () => {
  const publication = move("submit-publication", { ...request, publicationversion: "3" }).issue;
  const referred = move(
    "refer",
    { tscreferral: "TSC agenda" },
    move("approve-release", approval, publication).issue,
  ).issue;
  expect(referred.done).toBe(false);
  expect(referred.resolution).toBeUndefined();
  const now = "2026-10-14T10:00:00Z";
  expect(move("tsc-open", { pollend: now }, referred).status).toBe(422);
  const poll = move("tsc-open", { pollend: "2026-10-15T10:00:00Z" }, referred).issue;
  expect(poll.status).toBe("tsc-poll");
  const vote = { position: "Negative", reason: "Test rationale" };
  expect(move("tsc-vote", vote, poll).status).toBe(200);
  expect(move("tsc-vote", vote, { ...poll, fields: { ...poll.fields, pollend: [now] } }).status).toBe(409);
  expect(move("tsc-vote", { position: "Unsupported" }, poll).status).toBe(422);
  const failed = move("tsc-decline", { tscdecision: "Failed e-vote" }, poll).issue;
  expect(failed.done).toBe(true);
  expect(failed.resolution).toBe("not-approved");
  expect(move("tsc-vote", vote, failed).status).toBe(409);
  const release = { publishedurl: "https://example.org/r3", publisheddate: "2026-11-15" };
  expect(move("publish", release, failed).status).toBe(409);
  const call = move("tsc-discuss", { tscdiscussion: "Review history" }, poll).issue;
  expect(move("tsc-vote", vote, call).status).toBe(409);
  const approved = move("tsc-approve", { tscdecision: "Pass with correction" }, call).issue;
  expect(approved.done).toBe(false);
  expect(move("publish", {}, approved).status).toBe(422);
  expect(move("publish", release, approved).issue.status).toBe("published");
});
