import { expect, test } from "bun:test";
import { joinTracker, type Issue } from "../../src/model";
import { FHIR_FEEDBACK } from "../../src/workflow/hl7";
import { ApiError } from "../api";
import { decisionCache, discoverActions } from "./workflowDecisions";

const { workflow, fieldSet } = FHIR_FEEDBACK;
const tracker = joinTracker(
  { id: "t", key: "FHIR", name: "Feedback", workflow: workflow.id, fieldSet: fieldSet.id, counter: 1 },
  workflow,
  fieldSet,
);
const issue = { id: "abc", versionId: "1", status: "triaged", type: "change-request", resolution: "persuasive" } as Issue;
const move = discoverActions(tracker, issue).proposed!;
function payload(id = "abc") {
  return {
    parameter: [
      { name: "questionnaire", resource: { resourceType: "Questionnaire", url: "url", version: "1" } },
      {
        name: "response",
        resource: {
          resourceType: "QuestionnaireResponse",
          subject: { reference: "Task/" + id },
          status: "in-progress",
          questionnaire: "url|1",
        },
      },
    ],
  };
}

test("discovery does no I/O and only opening a move loads its form", async () => {
  const calls: string[] = [];
  const cache = decisionCache(async (path) => {
    calls.push(path);
    return payload();
  });
  const { moves, preferred, proposed } = discoverActions(tracker, issue);
  expect(moves.length).toBeGreaterThan(1);
  expect(preferred).toContain(proposed!);
  expect(calls).toEqual([]);
  const first = cache.select(issue, move, "chair");
  expect(cache.select(issue, move, "chair")).toBe(first);
  await first;
  await cache.select(issue, move, "chair");
  expect(calls).toEqual(["Task/abc/$populate?transition=resolve-change"]);
  await cache.select(
    issue,
    moves.find((m) => m.code !== move.code)!,
    "chair",
  );
  expect(calls.length).toBe(2);
});
test("version, issue and actor changes invalidate cached permissions", async () => {
  let n = 0;
  const cache = decisionCache(async (path) => {
    n++;
    return payload(path.split("/")[1]);
  });
  await cache.select(issue, move, "one");
  const updated = { ...issue, versionId: "2" };
  await cache.select(updated, move, "one");
  await cache.select(updated, move, "two");
  await cache.select({ ...updated, id: "other" }, move, "two");
  expect(n).toBe(4);
});
test("late results cannot open an action for another actor", async () => {
  const cache = decisionCache(async () => payload());
  const stale = cache.select(issue, move, "one");
  const next = cache.select(issue, move, "two");
  await expect(stale).rejects.toThrow();
  expect((await next).qr.questionnaire).toBe("url|1");
});
test("policy denials and conflicts preserve status and diagnostics, and allow retry", async () => {
  for (const status of [403, 409, 412, 503]) {
    const error = new ApiError(status, { issue: [{ diagnostics: "Policy check " + status }] });
    let denied = true;
    const cache = decisionCache(async () => {
      if (denied) throw error;
      return payload();
    });
    await expect(cache.select(issue, move, "a")).rejects.toBe(error);
    denied = false;
    expect((await cache.select(issue, move, "a")).q.url).toBe("url");
  }
});
test("rejects mismatched Task and stale form version", async () => {
  const stale = payload();
  stale.parameter[0].resource.version = "2";
  for (const result of [payload("wrong"), stale])
    await expect(decisionCache(async () => result).select(issue, move, "actor")).rejects.toThrow("verify");
});
