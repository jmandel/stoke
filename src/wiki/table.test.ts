import { expect, test } from "bun:test";
import { applyEdits, merge3 } from "./merge";
import { gridOf, gridEdits, setCell, blankTable, pastedGrid } from "./table";
import { compositionToPage, draftComposition, markdownToSections, pageComposition, publishedFrom, sectionsToMarkdown } from "./model";

const rich = "| **Time** | Topic |\n| :--- | ---: |\n| 11:00 | [[One]]<br>More \\| code |\n|   | end |";
const grid = gridOf(rich)!;

test("edit a cell without rebuilding rows, formatting, alignment or links", () => {
  expect(grid.rows[1][1].value).toBe("[[One]]<br>More \\| code");
  const left = applyEdits(rich, [setCell(grid.rows[1][0], "11:30")]);
  const right = applyEdits(rich, [setCell(grid.rows[2][0], "a|b")]);
  expect(merge3(rich, left, right)).toBe(rich.replace("11:00", "11:30").replace("|   |", "| a\\|b  |"));
  expect(gridOf(right)?.rows[2][0].value).toBe("a\\|b");
});

test("row and column edits are reversible without disturbing other cells", () => {
  for (const [add, remove, row, col] of [["addColumn", "dropColumn", 1, 1], ["addRow", "dropRow", 2, 0]] as const) {
    const source = applyEdits(rich, gridEdits(grid, 1, 0, add).reverse());
    expect(applyEdits(source, gridEdits(gridOf(source)!, row, col, remove).reverse())).toBe(rich);
  }
  expect(gridEdits(grid, 0, 1, "dropRow")).toEqual([]);
  expect(gridOf(blankTable(3, 2))?.rows).toHaveLength(3);
  expect(gridOf("| a | b |\n|---|---|\n| short |")).toBeUndefined();
  expect(pastedGrid("Text\n\tindented")).toBeUndefined();
  expect(pastedGrid("One\tTwo\r\nA\tB\r\n")).toBe("| One | Two |\n| --- | --- |\n| A | B |");
});

test("a table edit round-trips next to opaque imports, live lists and asides through draft and publish", () => {
  const md = "## Agenda\n\n<!-- external -->\n\n" + rich + "\n\n```issues\nspace = this space\nshow key, summary\n```\n\n## Resources {aside}\n\n![[Handbook#Scope]]\n\n```opaque\n## Keep this verbatim.\n```\n";
  const page = pageComposition({ id: "abc", space: "devices", title: "Minutes", sections: markdownToSections(md) });
  const next = md.replace(rich, applyEdits(rich, [setCell(grid.rows[2][1], "close")]));
  const draft = draftComposition(page, { title: "Minutes", sections: markdownToSections(next) });
  expect(sectionsToMarkdown(compositionToPage(publishedFrom(page, draft, "editor")).sections)).toBe(md.replace("end |", "close |"));
});
