import { expect, test } from "bun:test";
import { ballotBase } from "../../src/ballot/model";
import { ballotLink } from "./ballotLink";

test("direct ballot forms lead to their round and ordinary forms remain fillable", () => {
  const q = { resourceType: "Questionnaire", status: "active", id: "ballot-bulk-cycle" } as const;
  expect(ballotLink({ ...q, url: ballotBase + q.id })).toBe("/ballots?round=ballot-bulk-cycle");
  expect(ballotLink({ ...q, url: ballotBase + "survey" })).toBeUndefined();
});
