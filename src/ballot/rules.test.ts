import { test, expect } from "bun:test";
import {
  type Round,
  type Feedback,
  type Submission,
  position,
  revise,
  closePositions,
  eligibleChoices,
  removeAction,
  tally,
} from "./rules";

const r: Round = {
  id: "sim",
  phase: "open",
  specification: "FHIR-us-core",
  opens: "2026-01-01T00:00:00Z",
  ends: "2026-01-02T00:00:00Z",
  pages: [],
  artifacts: [],
};
const now = Date.parse(r.opens),
  close = Date.parse(r.ends);
const pool = (): Submission[] =>
  ["one", "two", "three"].map((member) => ({
    id: "s-" + member,
    round: r.id,
    member,
    organization: "simulated",
    explicit: "no-vote",
    votes: [],
  }));
const a: Feedback = {
  id: "jira-fhir-60100",
  versionId: "1",
  type: "change-request",
  status: "triaged",
  tracker: "tracker-fhir",
  fields: { specification: ["FHIR-us-core"] },
};
const b = { ...a, id: "jira-fhir-60093" };
test("two voters on one issue, two issues on one submission, withdrawal independent of original close", () => {
  const rows = pool();
  rows[0] = revise(r, rows, "one", now, "negative", a);
  rows[0] = revise(r, rows, "one", now, "negative", b);
  rows[1] = revise(r, rows, "two", now, "affirmative", a);
  const atClose = closePositions(
    r,
    rows,
    new Map([
      [a.id, a],
      [b.id, b],
    ]),
    close,
  );
  expect(atClose.map(position)).toEqual(["negative", "affirmative", "no-vote"]);
  const closed: Round = { ...r, phase: "reconciling" };
  const resolved = { ...a, versionId: "2", status: "resolved-change-required" };
  expect(removeAction(closed, atClose[0], a, close)).toBe("retract");
  expect(removeAction(closed, atClose[1], resolved, close)).toBeUndefined();
  expect(() => revise(closed, atClose, "one", close, "withdraw", a)).toThrow();
  const next = revise(closed, atClose, "one", close, "withdraw", resolved);
  expect(position(next)).toBe("negative");
  expect(next.votes.filter((v) => !v.removed).map((v) => v.issue)).toEqual([b.id]);
  expect(atClose[0].votes[0]).toEqual({ issue: a.id, version: "1", choice: "negative" });
  expect(position(atClose[1])).toBe("affirmative");
  expect(() => revise({ ...closed, phase: "final" }, atClose, "one", close, "withdraw", resolved)).toThrow();
});
test("eligibility comes from registration, window, feedback state and scope", () => {
  const choices = (i: Feedback) => eligibleChoices(r, pool(), "one", i, now);
  expect(choices({ ...a, type: "technical-correction" })).toEqual(["affirmative"]);
  expect(choices({ ...a, fields: { specification: ["FHIR-core"] } })).toEqual([]);
  expect(choices({ ...a, status: "applied" })).toEqual([]);
  expect(choices({ ...a, status: "waiting-for-input" })).toEqual(["affirmative", "negative"]);
  expect(eligibleChoices(r, pool(), "guest", a, now)).toEqual([]);
  for (const t of [now - 1, close]) expect(eligibleChoices(r, pool(), "one", a, t)).toEqual([]);
  const narrow = { ...r, artifacts: ["Observation"], pages: ["search"] };
  expect(eligibleChoices(narrow, pool(), "one", a, now)).toEqual([]);
  expect(
    eligibleChoices(narrow, pool(), "one", { ...a, fields: { ...a.fields, relatedpages: ["search"] } }, now),
  ).toContain("affirmative");
  const other = { ...revise(r, pool(), "one", now, "negative", a), round: "different" };
  expect(eligibleChoices(r, [...pool(), other], "one", a, now)).toEqual([]);
});
test("last unvote gives abstain, explicit votes cannot override comments", () => {
  const rows = pool();
  rows[0] = revise(r, rows, "one", now, "negative", a);
  expect(() => revise(r, rows, "one", now, "affirmative")).toThrow();
  expect(() => revise(r, rows, "one", now, "retract", a)).toThrow();
  rows[0] = revise(r, rows, "one", now, "unvote", a);
  expect(position(rows[0])).toBe("abstain");
  expect(position(revise(r, rows, "one", now, "affirmative", a))).toBe("affirmative");
});
test("same-organization following is resolved at close, then each ballot is independent", () => {
  const rows = pool();
  rows[0] = revise(r, rows, "one", now, "negative", a);
  rows[1] = revise(r, rows, "two", now, "follow", undefined, rows[0].id);
  rows[2].organization = "different";
  expect(() => revise(r, rows, "three", now, "follow", undefined, rows[0].id)).toThrow();
  const closed = closePositions(r, rows, new Map([[a.id, a]]), close);
  expect(closed.map(position)).toEqual(["negative", "negative", "no-vote"]);
  const next = revise({ ...r, phase: "reconciling" }, closed, "two", close, "retract", a);
  expect(position(next)).toBe("abstain");
  expect(position(closed[0])).toBe("negative");
});

test("a registered voter can return and revise an overall vote without issue votes", () => {
  const rows = pool();
  expect(() => revise(r, rows, "one", now - 1, "affirmative")).toThrow();
  expect(() => revise(r, rows, "one", now, "negative")).toThrow("change request");
  rows[0] = revise(r, rows, "one", now, "affirmative");
  expect(position(rows[0])).toBe("affirmative");
  rows[0] = revise(r, rows, "one", close - 1, "abstain");
  expect(() => revise(r, rows, "one", close, "affirmative")).toThrow();
  const final = closePositions(r, rows, new Map(), close);
  expect(position(final[0])).toBe("abstain");
  expect(final[0].votes).toEqual([]);
});

test("a follower's direct vote elsewhere takes priority over a later copied negative", () => {
  const rows = pool();
  const other = { ...r, id: "z-other" };
  const registration = { ...rows[1], id: "other-two", round: other.id };
  rows.push(revise(other, [registration], "two", now, "affirmative", a));
  rows[0] = revise(r, rows, "one", now, "affirmative");
  rows[1] = revise(r, rows, "two", now, "follow", undefined, rows[0].id);
  rows[0] = revise(r, rows, "one", now, "negative", a);
  const feedback = new Map([[a.id, a]]);
  const [source, follower] = closePositions(r, rows, feedback, close);
  expect(position(source)).toBe("negative");
  expect(follower.votes).toEqual([]);
  expect(position(follower)).toBe("affirmative");
  expect(closePositions(other, rows, feedback, close)[0].votes).toEqual(rows[3].votes);
});

test("a follower whose copied comments were all cast elsewhere closes as abstain, not no-vote", () => {
  const rows = pool();
  const other = { ...r, id: "z-other" };
  const registration = { ...rows[1], id: "other-two", round: other.id };
  rows.push(revise(other, [registration], "two", now, "affirmative", a));
  rows[1] = revise(r, rows, "two", now, "follow", undefined, (rows[0] = { ...rows[0], explicit: "affirmative" }).id);
  // This leader takes part only through a comment.
  rows[0] = { ...rows[0], explicit: "no-vote", votes: [{ issue: a.id, version: "1", choice: "negative" }] };
  const [leader, follower, absent] = closePositions(r, rows, new Map([[a.id, a]]), close);
  expect(position(leader)).toBe("negative");
  expect(follower.votes).toEqual([]);
  expect(position(follower)).toBe("abstain");
  expect(position(absent)).toBe("no-vote");
  expect(tally([leader, follower, absent]).returned).toBe(2);
});
