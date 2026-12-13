import { expect, test } from "bun:test";
import { peopleIndex, typingMention } from "./mentionHandles";
const long = "cat-" + "x".repeat(44);
const people = peopleIndex(
  new Map([
    [long, { id: long, name: "Test Author" }],
    ["one", { id: "one", name: "Test one", login: "test.a" }],
    ["two", { id: "two", name: "Test two", login: "ambiguous" }],
    ["three", { id: "three", name: "Test three", login: "ambiguous" }],
  ]),
);
test("comment mentions resolve imported ids and logins exactly once outside code", () => {
  expect(
    people.recipients("(@TEST.A), @one. @" + long + "! @ambiguous x@two /@three `@two`\n~~~\n@three\n~~~"),
  ).toEqual([{ reference: "Practitioner/one" }, { reference: "Practitioner/" + long }]);
  expect(people.recipients("@one.foo @" + long + "y")).toEqual([]);
  expect(people.find("Author")[0].id).toBe(long);
  expect(people.handle(people.find("two")[0])).toBe("two");
  expect(people.display("@" + long)).toBe("@Test Author");
});
test("picker follows caret outside links, email and inline code", () => {
  expect(typingMention("foo @a bar", 6)).toEqual({ start: 4, end: 6, query: "a" });
  for (const s of ["a@one", "/@one", "@one.", "`see @one`"])
    expect(typingMention(s, s.endsWith("`") ? s.length - 1 : s.length)).toBeUndefined();
});
