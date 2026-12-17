import { expect, test } from "bun:test";
import { EXT } from "../model";
import { intakeReceipts, intakeTransactions } from "./communityTransactions";

function proposal(id: string, target?: string) {
  return {
    subject: "Task/" + id, before: { version: 3 },
    resources: [
      { resourceType: "Task", id, extension: target ? [{ url: EXT.link, extension: [
        { url: "type", valueCode: "duplicates" },
        { url: "target", valueReference: { reference: "Task/" + target } },
      ] }] : [] },
      { resourceType: "Provenance", id: "history-" + id },
    ],
  };
}

test("one directed link groups both guarded replacements with their create-only children in either order", () => {
  const a = proposal("a", "b"), b = proposal("b"), c = proposal("c");
  const [pair, single] = intakeTransactions([b, c, a]);
  expect(pair.rows).toEqual([a,b]);
  expect(single.rows).toEqual([c]);
  expect(pair.bundle).toEqual(intakeTransactions([a,b])[0].bundle);
  expect(pair.bundle.entry.map(e => e.request)).toEqual(["a","b"].flatMap(id => [
    { method: "PUT", url: "Task/" + id, ifMatch: 'W/"3"' },
    { method: "PUT", url: "Provenance/history-" + id, ifNoneMatch: "*" },
  ]));
  expect(intakeTransactions([{ ...c, before: undefined }])[0].bundle.entry[0].request)
    .toEqual({ method: "PUT", url: "Task/c", ifNoneMatch: "*" });
});

test("reject a missing peer, self-link, wrong subject or repeated child before any transaction", () => {
  const a = proposal("a", "b"), b = proposal("b");
  expect(() => intakeTransactions([a])).toThrow("Incomplete");
  expect(() => intakeTransactions([proposal("a", "a")])).toThrow("Incomplete");
  expect(() => intakeTransactions([{ ...a, subject: "Task/d" }])).toThrow("Missing");
  b.resources[1] = a.resources[1];
  expect(() => intakeTransactions([a,b])).toThrow("Repeated");
});

test("the transaction digest covers preconditions, linked content and dependent resources", () => {
  const a = proposal("a", "b"), b = proposal("b");
  const receipt = intakeReceipts([a,b]);
  expect(receipt).toEqual(intakeReceipts([b,a]));
  expect(receipt.map(r => r.subjects)).toEqual([["Task/a","Task/b"]]);
  b.before.version++;
  expect(intakeReceipts([a,b])).not.toEqual(receipt);
  b.before.version--;
  b.resources[1].id = "another-proof";
  expect(intakeReceipts([a,b])).not.toEqual(receipt);
});
