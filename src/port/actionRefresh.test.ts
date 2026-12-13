import { test, expect } from "bun:test";
import { markdownToSections, pageComposition, compositionToPage, sectionsToMarkdown } from "../wiki/model";
import { refreshActionReports } from "./actionRefresh";
const fixture = (name: string, report: string) =>
  pageComposition({
    id: "cf-123",
    title: "Test",
    space: "test",
    author: "u-you",
    sections: markdownToSections(
      "<!-- Ported from Confluence (version 1) -->\n\n- [ ] @" + name + " Test\n\n## Agenda\n\n" + report,
    ),
  });
test("scoped refresh changes reports without remapping people or rewriting unrelated text", () => {
  const cur = fixture("old", "```actions\nin this space\n```");
  const converted = fixture("new", "```actions\nlabel = meeting\ndone = false\n```");
  const result = refreshActionReports(cur, converted, 1);
  const md = sectionsToMarkdown(compositionToPage(result).sections);
  expect(md).toContain("@old");
  expect(md).toContain("label = meeting");
  expect(md).not.toContain("in this space");
  expect(refreshActionReports(result, converted, 1)).toEqual(result);
  expect(() => refreshActionReports(cur, converted, 2)).toThrow();
});
