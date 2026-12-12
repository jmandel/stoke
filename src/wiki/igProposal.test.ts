import { expect, test } from "bun:test";
import { proposalDraft, proposalGaps } from "./igProposal";
import { markdownToSections, sectionsToMarkdown } from "./model";

const source = markdownToSections(
  [
    '<!-- Ported from the Confluence template "FHIR IG Proposal" (67272751) in FHIR. -->',
    "##### <!-- 1. Make the title of this page the name of your IG Proposal -->",
    "## Committee Approval Date:",
    "##### <!-- Date the sponsor approved this proposal -->",
    "## Proposed IG Title:",
    "##### <!-- Use the same title here -->",
    "## Timelines:",
    "##### <!-- When is the first ballot? -->",
    "```\n\n```",
    "## FMG Notes",
    "##### <!-- Leave blank -->",
  ].join("\n\n")
);

test("template prompts are guidance, distinct from authored text and the index labels", () => {
  const copy = sectionsToMarkdown(proposalDraft(source, "APIX"));
  expect(copy).toContain("## Proposed IG Title:\n\nAPIX");
  expect(copy).toContain("## FMG Notes");
  expect(copy).toContain("- Status: Pending\n- Labels: fhir-ig-proposal");
  expect(copy).not.toContain("<!--");
  expect(copy).not.toContain("```");
  const gaps = proposalGaps(source, copy);
  expect(gaps.map((g) => g.heading)).toEqual(["Committee Approval Date:", "Timelines:"]);
  expect(gaps[0].sponsor).toBe(true);
  expect(gaps[1].hint).toBe("When is the first ballot?");
});

test("a removed heading can be restored, while answered sections leave the list", () => {
  const text = "## committee approval DATE\n\n2026-09-15\n\n## Timelines:\n\nJanuary 2027";
  const gaps = proposalGaps(source, text);
  expect(gaps).toHaveLength(1);
  expect(gaps[0]).toMatchObject({ heading: "Proposed IG Title:", removed: true });
});

test("later template edits keep authored content and properties", () => {
  const edited = markdownToSections("## Timelines:\n\nJanuary 2027\n\n## Properties\n\n- Labels: fhir-ig-proposal");
  expect(proposalDraft(edited, "APIX")).toEqual(edited);
});
