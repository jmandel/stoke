import { expect, test } from "bun:test";
import { highlightRanges, snippet } from "./searchExcerpt";

test("prefer the intact phrase and keep narrative as plain text", () => {
  const text =
    "Ballot <b>items</b> from the review. " + "gap ".repeat(80) + "<p>Ballot review &amp; motions</p>";
  expect(snippet(text, "", '"ballot review"')).toEndWith("Ballot review & motions");
  expect(snippet(text, "Ballot review", "review ballot")).toBeUndefined();
  expect(snippet(undefined, "", "minutes")).toBeUndefined();
});

test("normalize mixed whitespace without changing the displayed words", () => {
  const text = " \n Minutes\u00a0for <b>May</b>   1\tand\r\n2\u2003";
  expect(snippet(text, "", "minutes for may 1")).toBe("Minutes for May 1 and 2");
});

test("prefer nearby distinct evidence including words missing from the title", () => {
  const agenda = "Trace trace trace. Trace and call. " + "gap ".repeat(75);
  const body = "Call for a motion to trace the decision";
  expect(snippet(agenda + body, "Trace call", "trace decision call")).toEndWith(body);
  expect(snippet(agenda, "Trace call", "trace decision call")).toBeUndefined();
  expect(snippet("Item 7 on our agenda", "", "December 7 minutes")).toBeUndefined();
  const wide = snippet("Review packet. " + "gap ".repeat(55) + "Decision.", "", "review decision");
  expect(wide).toStartWith("Review");
  expect(wide).toContain("Decision");
  expect(wide!.length).toBeLessThanOrEqual(252);
});

test("bound excerpts even with no whitespace, unmatched tags or oversized queries", () => {
  const text = "<".repeat(50000) + "🌐".repeat(1000) + "review" + "🌐".repeat(5000);
  const result = snippet(text, "", "review")!;
  expect(result).toContain("review");
  expect(result.length).toBeLessThanOrEqual(192);
  expect(result).toBe(new TextDecoder().decode(new TextEncoder().encode(result)));
  expect(snippet("x".repeat(4000), "", "x".repeat(4000))).toBeUndefined();
});

test("highlight actual text including combining accents, punctuation and nonadjacent words", () => {
  const text = "İ México 🌐 cafe\u0301 approval";
  const marked = highlightRanges(text, "café mexico").map((r) => text.slice(r.start, r.end));
  expect(marked).toEqual(["México", "cafe\u0301"]);
  expect(highlightRanges("See FHIR-12", "FHIR-12")).toEqual([{ start: 4, end: 11 }]);
  expect(highlightRanges("Minutes", "")).toEqual([]);
});
