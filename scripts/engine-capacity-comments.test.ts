import { expect, test } from "bun:test";
import { addInvolved, EXT } from "../src/model";
import {
  checkCommentDeck,
  commentActions,
  commentFixtureProblem,
  CommentHttpError,
} from "./engine-capacity-comments";
import { commentStats, windows } from "./engine-capacity-report";

const ref = "Task/jira-fhir-28018",
  actor = "load-reader-233",
  message = "private text";
const submit = async () => ({ id: "saved" });
const read = async (key: string) => {
  if (key.startsWith("Task/")) {
    const task = { id: key.split("/")[1] };
    addInvolved(task, [actor]);
    return task;
  }
  return {
    id: "saved",
    partOf: [{ reference: ref }],
    sender: { reference: "Practitioner/" + actor },
    payload: [{ contentString: message }],
  };
};
function response(status: number, diagnostics: string) {
  return new CommentHttpError(
    status,
    new TextEncoder().encode(
      JSON.stringify({
        resourceType: "OperationOutcome",
        issue: [{ diagnostics, details: { text: message } }],
      })
    )
  );
}

test("failed public preflight finds the first bad ordinal only when tracing and propagates infrastructure errors", async () => {
  const keys = Array.from({ length: 2400 }, (_, i) => String(i));
  let calls = 0;
  const check = async (batch: string[]) => {
    calls++;
    if (batch.includes("1971") || batch.includes("2233")) throw Error("Missing or unavailable reference");
  };
  const abort = (index: number): never => {
    throw Error("invalid " + index);
  };
  await expect(checkCommentDeck(keys, check)).rejects.toThrow("Missing or unavailable reference");
  expect(calls).toBe(1);
  calls = 0;
  await expect(checkCommentDeck(keys, check, abort)).rejects.toThrow("invalid 1971");
  expect(calls).toBeLessThanOrEqual(13);
  await expect(
    checkCommentDeck(
      keys,
      async () => {
        throw Error("database offline");
      },
      abort
    )
  ).rejects.toThrow("database offline");
  calls = 0;
  await checkCommentDeck(keys.slice(0, 20), check, abort);
  expect(calls).toBe(1);
  expect(commentFixtureProblem({ resourceType: "Practitioner", active: false })).toBe("inactive");
  expect(commentFixtureProblem({ resourceType: "Practitioner", active: true })).toBeUndefined();
  expect(commentFixtureProblem({ resourceType: "Task" })).toBe("missingTracker");
  expect(
    commentFixtureProblem({
      resourceType: "Task",
      extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker" } }],
    })
  ).toBeUndefined();
});

test("only the exact 422 OperationOutcome denotes a reference failure, and failed submissions never retry or read", async () => {
  const comment = commentActions();
  const missing = "Missing or unavailable reference";
  for (const [status, diagnostics, reason] of [
    [422, missing, "reference"],
    [422, message, "http"],
    [401, message, "http"],
    [404, missing, "http"],
    [503, message, "http"],
  ] as const) {
    let posts = 0,
      reads = 0;
    const result = await comment(
      ref,
      actor,
      message,
      async () => {
        posts++;
        throw response(status, diagnostics);
      },
      async () => {
        reads++;
      }
    );
    expect(result.failures).toEqual([{ stage: "post", status, reason }]);
    expect(JSON.stringify(result)).not.toContain(message);
    expect([posts, reads]).toEqual([1, 0]);
  }
  const failed = await comment(
    ref,
    actor,
    message,
    async () => {
      throw new DOMException(message, "TimeoutError");
    },
    read
  );
  expect(failed.failures).toEqual([{ stage: "post", reason: "timeout" }]);
});

test("both failed peer reads are counted under one action and private text never reaches the report", async () => {
  const comment = await commentActions()(ref, actor, message, submit, async (key) => {
    if (key === ref) throw response(404, message);
    return { id: "different", payload: [{ contentString: message }] };
  });
  expect(comment.failures).toEqual([
    { stage: "readComment", reason: "mismatch" },
    { stage: "readTask", status: 404, reason: "http" },
  ]);
  const row = { kind: "comment", j: 0, ms: 20, lag: 0, error: "Comment action failed" };
  const [run] = windows([{ ...row, comment }], 1);
  expect(run.report[0].failed).toBe(1);
  expect(run.comments[0]).toMatchObject({
    posts: 1,
    failedActions: 1,
    overlap: false,
    failures: "readComment mismatch × 1, readTask 404 http × 1",
  });
  expect(JSON.stringify(run)).not.toContain(message);
  expect(commentStats([row])).toEqual([]);
  expect(() => commentStats([row, {...row,comment}])).toThrow("Incomplete comment diagnostics");
  const malformed = JSON.parse(JSON.stringify(comment));
  malformed.failures[0].reason = message;
  expect(() => commentStats([{...row,comment:malformed}])).toThrow("Invalid comment diagnostic");
});

test("only concurrently outstanding submissions on the same issue count as overlapping", async () => {
  const comment = commentActions();
  const barrier = Promise.withResolvers<{ id: string }>();
  const first = comment(ref, actor, message, () => barrier.promise, read);
  const other = await comment("Task/elsewhere", actor, message, submit, async () => {
    throw Error(message);
  });
  const second = await comment(ref, actor, message, submit, read);
  barrier.resolve({ id: "saved" });
  const original = await first;
  const later = await comment(ref, actor, message, submit, read);
  expect([original.overlap, second.overlap, other.overlap, later.overlap]).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(JSON.stringify(other)).not.toContain(message);
  expect(
    commentStats(
      [original, second, later].map((comment, j) => ({ kind: "comment", j, ms: 50, lag: 0, comment }))
    )
  ).toMatchObject([
    { overlap: false, posts: 1, failedActions: 0 },
    { overlap: true, posts: 2, failedActions: 0 },
  ]);
});
