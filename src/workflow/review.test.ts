import { expect, test } from "bun:test";
import { changedReview, groupedReviews, readReviewRequest, reviewInputs, reviewOf, scopeVersion, type ReviewRound } from "./review";
import { EXT, taskToIssue } from "../model";

const input = {
  reviewRound: "urn:uuid:" + crypto.randomUUID(),
  reviewScope: "Task/scope/_history/7",
  reviewQuestion: "Is this scope complete?",
  reviewGroup: [{ reference: "Group/team-b" }, { reference: "Group/team-a" }],
};
const request = readReviewRequest(input);
const round: ReviewRound = { ...request, groups: request.groups.map((id) => ({ id, name: "Review group " + id })) };
function child(group: string, r = round) {
  return {
    resourceType: "Task",
    id: "review-" + group,
    partOf: [{ reference: "Task/scope" }],
    input: reviewInputs(r),
    extension: [{ url: EXT.issueSpace, valueReference: { reference: "Group/" + group } }],
    authoredOn: "2026-12-10",
    status: "requested",
  };
}
test("version and roster request reject ambiguous identifiers and repeated groups", () => {
  expect(request.groups).toEqual(["team-a", "team-b"]);
  for (const ref of [
    "Task/scope",
    "Task/../_history/7",
    "Task/a/_history/..",
    "Composition/a/_history/1",
    "/Task/a/_history/1",
    "Task/a/_history/7?x",
  ])
    expect(scopeVersion(ref)).toBeUndefined();
  for (const group of ["Group/..", "Group/../test", "Practitioner/team-a", "Group/team-b"])
    expect(() => readReviewRequest({ ...input, reviewGroup: [input.reviewGroup[0], { reference: group }] })).toThrow();
  expect(() => readReviewRequest({ ...input, reviewRound: "not-a-uuid" })).toThrow();
  expect(() => readReviewRequest({ ...input, reviewQuestion: " " })).toThrow();
  expect(() =>
    readReviewRequest({
      resourceType: "Parameters",
      parameter: [
        { name: "reviewRound", valueUuid: input.reviewRound },
        { name: "reviewRound", valueUuid: input.reviewRound },
      ],
    }),
  ).toThrow("one reviewRound");
});
test("typed Task inputs retain submitted scope, roster and question independently of status", () => {
  const task = child("team-a");
  expect(reviewOf(task)).toEqual(round);
  expect(changedReview(task, { ...task, status: "completed" })).toBeFalse();
  expect(changedReview(task, child("team-b"))).toBeTrue();
  expect(changedReview(task, { ...task, input: [] })).toBeTrue();
  expect(changedReview(task, { ...task, partOf: [{ reference: "Task/other" }] })).toBeTrue();
  expect(changedReview(task, child("team-a", { ...round, question: "Different question" }))).toBeTrue();
});
test("a missing request is visible, standalone links stay separate, same-version rounds retain identity", () => {
  const second = { ...round, id: crypto.randomUUID() };
  const legacy = { ...child("team-b"), input: [] };
  const { rounds, separate } = groupedReviews([child("team-a"), child("team-a", second), child("team-b", second), legacy].map(taskToIssue));
  expect(separate).toHaveLength(1);
  expect(rounds).toHaveLength(2);
  const partial = rounds.find((r) => r.round.id === round.id)!;
  expect(partial.requests.size).toBe(1);
  expect(partial.round.groups).toHaveLength(2);
});

test("review due dates are optional calendar dates, independent of the approved scope", () => {
  expect(readReviewRequest({...input,reviewDue:"2028-02-29"}).due).toBe("2028-02-29");
  expect(readReviewRequest(input).due).toBeUndefined();
  for (const reviewDue of ["2027-02-29", "2026-07-12T10:00:00Z", "2026-13-01", ["2026-10-02","2026-10-03"]])
    expect(()=>readReviewRequest({...input,reviewDue})).toThrow();
});
