import { expect, test } from "bun:test";
import { markerContexts } from "./commentMarkers";

test("use source markers to identify a changed, formatted or repeated passage", () => {
  const mark = markerContexts(
    '<p>Review it</p><p>Now <ac:inline-comment-marker ac:ref="x">Review <em>it</em></ac:inline-comment-marker> later.</p>',
  );
  expect(mark("x")).toEqual({ prefix: "Review itNow ", marker: "Review it", suffix: " later." });
  expect(mark("none")).toBeUndefined();
});
test("neither expose macro settings nor span disjoint text islands", () => {
  const mark = markerContexts(
    '<ac:structured-macro><ac:parameter>hidden</ac:parameter></ac:structured-macro><ac:inline-comment-marker ac:ref="a">A</ac:inline-comment-marker><ac:inline-comment-marker ac:ref="b">B</ac:inline-comment-marker>gap<ac:inline-comment-marker ac:ref="b">C</ac:inline-comment-marker>',
  );
  expect(mark("a")?.prefix).toBe("");
  expect(mark("b")).toBeUndefined();
});
