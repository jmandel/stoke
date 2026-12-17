import { expect, test } from "bun:test";
import { fuse } from "./fusion";

test("semantic evidence can overturn lexical order without duplicating long pages", () => {
  const a = { key: "a", pos: 1 },
    b = { key: "b", pos: 2 },
    c = { key: "c", pos: 3 };
  expect(fuse([a, b, c], [c, c, { ...b, pos: 4 }])).toEqual([c, b, a]);
  expect(fuse([a, b, c], [])).toEqual([a, b, c]);
  expect(fuse([], [c, c, b])).toEqual([c, b]);
  expect(fuse([a, b], [{ ...b, pos: 5 }])[0]).toEqual({ key: "b", pos: 5 });
});
