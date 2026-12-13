import { expect, test } from "bun:test";
import { branchIds, placements, siblingOrder, placed } from "./placement";
import { compositionToPage, pageComposition } from "./model";
const row = (id: string, parent?: string, order?: number) => ({ id, title: id, parent, order });
test("every gap in mixed numbered and alphabetic siblings keeps the others in place", () => {
  for (const ranks of [
    [1, 1, 1, undefined],
    [1, 1.0000001, 2],
    [undefined, undefined, undefined],
    [2, 4, undefined, undefined],
    [0, -8, 9],
  ]) {
    const children = ranks.map((n, i) => row(String(i), "parent", n)).sort(siblingOrder);
    const rows = [row("parent"), row("moving"), ...children];
    for (let i = 0; i <= children.length; i++) {
      const plan = placements(rows, "moving", "parent", children[i]?.id ?? "");
      const expected = children.map((r) => r.id);
      expected.splice(i, 0, "moving");
      const actual = rows
        .map((r) => ({ ...r, ...plan.find((p) => p.id === r.id) }))
        .filter((r) => r.parent === "parent")
        .sort(siblingOrder)
        .map((r) => r.id);
      expect(actual).toEqual(expected);
    }
  }
});
test("placement preserves sections and unrelated extensions and rejects invalid targets", () => {
  const rows = [row("p"), row("a", "p"), row("b", "a"), { ...row("t"), template: true as const }];
  expect([...branchIds(rows, "p")]).toEqual(["p", "a", "b"]);
  for (const target of ["a", "b", "t", "gone"]) expect(() => placements(rows, "a", target, undefined)).toThrow();
  expect(() => placements(rows, "a", "p", "b")).toThrow();
  const page = pageComposition({
    id: "a",
    title: "Topic",
    space: "space",
    parent: "p",
    order: 3,
    sections: [{ markdown: "Notes" }],
  });
  const moved = placed(page, { id: "a", order: 0 });
  expect(moved.section).toBe(page.section);
  expect(compositionToPage(moved).parent).toBeUndefined();
  expect(compositionToPage(moved).order).toEqual(0);
});
