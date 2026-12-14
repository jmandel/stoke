import { test, expect } from "bun:test";
import { decisionFixtures } from "../decisions";
import { checkIssue } from "./issue";
import { requireValid } from ".";

test("unusable responses and stalled validators fail closed", async () => {
  for (const outcome of [
    undefined,
    {},
    { resourceType: "OperationOutcome", issue: [] },
    {
      resourceType: "OperationOutcome",
      issue: [{ severity: "ok", code: "processing" }],
    },
  ]) {
    await expect(
      requireValid({ timeoutMs: 100, validate: async () => outcome }, "{}")
    ).rejects.toMatchObject({ status: 503 });
  }
  let aborted = false;
  await expect(
    requireValid(
      {
        timeoutMs: 10,
        validate: (_, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(Error());
            });
          }),
      },
      "{}"
    )
  ).rejects.toMatchObject({ status: 503 });
  expect(aborted).toBe(true);
});

test("issue differential requires exactly one key, space and tracker", async () => {
  const original = (await decisionFixtures()).submissions.change.bundle.entry[0]
    .resource;
  checkIssue(original);
  for (const patch of [
    { priority: undefined },
    { description: undefined },
    { groupIdentifier: { value: "ignored" } },
    { identifier: [] },
    { identifier: original.identifier.map((i: any) => ({ system: i.system })) },
    { identifier: [...original.identifier, ...original.identifier] },
    { extension: [] },
    { extension: [...original.extension, ...original.extension] },
    { note: [{ text: "one" }, { text: "two" }] },
  ])
    expect(() => checkIssue({ ...original, ...patch })).toThrow();
});
