import { expect, test } from "bun:test";
import { fieldExtension, votePerson } from "../model";
import { votePeople } from "./votePeople";

test("import preserves the exact spelling and only links unambiguous full names", () => {
  const tag = votePeople(
    new Map([
      ["a", "Jane Doe"],
      ["b", "Lee Smith"],
      ["c", "Lee Smith"],
      ["d", "J. Smith"],
      ["x", "Bob"],
    ])
  );
  for (const text of ["Jane  DOE", "Lee Smith", "J. Smith", "Bob", "Jane Do", "J Doe"]) {
    const task = { extension: [fieldExtension({ key: "votemover", type: "text" }, text)] };
    tag(task);
    tag(task);
    expect(votePerson(task, "votemover", text)).toBe(text === "Jane  DOE" ? "a" : undefined);
    expect(votePerson(task, "votemover", "Different Person")).toBeUndefined();
    expect(votePerson(task, "voteseconder", text)).toBeUndefined();
  }
});
