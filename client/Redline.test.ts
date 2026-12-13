import { expect, test } from "bun:test";
import { wordChanges } from "./Redline";

test("redlines replace complete words and preserve the two source texts", () => {
  expect(wordChanges("on Monday", "on Friday")).toEqual([
    [0, "on "],
    [-1, "Monday"],
    [1, "Friday"],
  ]);
  for (const [a, b] of [
    ["", "first"],
    ["gone", ""],
    ["a\nb", "a\r\nb"],
    ["Δείγμα 🗓️", "Δείγμα ✏️"],
    ["FHIR-123", "FHIR-124"],
    ["<a>", "@bob & $1"],
  ]) {
    const parts = wordChanges(a, b)!;
    expect(
      parts
        .filter(([op]) => op !== 1)
        .map(([, text]) => text)
        .join(""),
    ).toBe(a);
    expect(
      parts
        .filter(([op]) => op !== -1)
        .map(([, text]) => text)
        .join(""),
    ).toBe(b);
  }
  const long = "a ".repeat(4000);
  expect(wordChanges(long + "old " + long, long + "new " + long)).not.toBeNull();
  expect(wordChanges("!".repeat(25000), "?".repeat(25000))).toBeNull();
});
