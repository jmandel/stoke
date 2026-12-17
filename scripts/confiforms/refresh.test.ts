import { expect, test } from "bun:test";
import { collectionId } from "./source";
import { parseDecisions, delta } from "./refresh";
import { entryFingerprint, suggestion } from "./placement";
import { publicContext } from "./site";

test("refresh keeps decisions attached to storage identity, even for identically named forms", () => {
  const rows = [
    { id: "entry-a", created: null, answers: { label: "short" } },
    { id: "entry-b", created: null, answers: { label: "complete" } },
  ];
  const key = collectionId("15", "form");
  const decision = {
    page: 15,
    name: "form",
    fingerprint: entryFingerprint(rows),
    reason: "full details",
    preferredEntry: "entry-b",
  };
  const reviewed = parseDecisions({ version: 1, decisions: { [key]: decision } });
  expect(suggestion(rows, reviewed[key])?.preferredEntry).toBe("entry-b");
  expect(suggestion(rows, reviewed[collectionId("16", "form")])).toBeUndefined();
  expect(suggestion([rows[0]], reviewed[key])?.reason).toBe("review-again");
  expect(suggestion(rows, { ...decision, preferredEntry: "missing" })?.reason).toBe("review-again");
  expect(() => parseDecisions({ version: 1, decisions: { [key]: { ...decision, page: 16 } } })).toThrow();
  expect(() => parseDecisions({ version: 1, decisions: { [key]: { ...decision, reason: "" } } })).toThrow();
});
test("new, changed and missing entries are distinct, repeat refresh has no delta", () => {
  const before = { a: "1", b: "2", c: "3" };
  expect(delta(before, { a: "1", b: "3", d: "4" })).toEqual({ added: ["d"], changed: ["b"], removed: ["c"] });
  expect(delta(before, before)).toEqual({ added: [], changed: [], removed: [] });
});
test("public merge context hides contact links and preserves wiki mentions", () => {
  expect(publicContext("Hi @account [Contact](mailto:person@example.org) or person%40example.org")).toBe(
    "Hi @account [Contact](REDACTED) or REDACTED",
  );
});
