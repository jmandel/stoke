import type { Section } from "./model";
import { markdownToSections } from "./model";

// The create-from-template macro on FHIR / Designers / IG Proposals.
export const igIndex = "cf-66928708";
export const igTemplate = "cf-tpl-67272751";
export const startProposal = `/pages/new?space=FHIR&parent=${igIndex}&template=${igTemplate}`;

export const isProposalSource = (ref?: string) => {
  const prefix = `Composition/${igTemplate}/_history/`;
  return ref?.startsWith(prefix) && /^[\w.-]+$/.test(ref.slice(prefix.length));
};

const name = (title?: string) => title?.replace(/:\s*$/, "").trim().toLowerCase();
const prompt = /^#####\s*<!--\s*(.*?)\s*-->\s*$/gm;

// Confluence placeholders were imported as level-five headings containing
// comments. Keep the prompts in the guide, separate from the author's prose.
function content(s: Section) {
  return s.markdown
    .replace(prompt, "")
    .replace(/<!-- Ported from the Confluence template .*?-->/g, "")
    .replace(/^```\n\s*```\s*$/gm, "")
    .trim();
}

export function proposalDraft(template: Section[], title: string): Section[] {
  const sections = template
    .map((s) => {
      const markdown = content(s) || (name(s.title) === "proposed ig title" ? title.trim() : "");
      return { ...s, markdown };
    })
    .filter((s) => s.title || s.markdown);
  // Global labels on template 67272751, using the same mapping as imported pages.
  if (!sections.some((s) => s.code === "properties"))
    sections.push({
      title: "Properties",
      code: "properties",
      markdown: "- Status: Pending\n- Labels: fhir-ig-proposal",
    });
  return sections;
}

export function proposalGaps(template: Section[], markdown: string) {
  const sections = markdownToSections(markdown);
  return template.flatMap((s) => {
    const key = name(s.title);
    if (!s.title || !key || key === "fmg notes" || key === "properties") return [];
    const matching = sections.filter((item) => name(item.title) === key);
    if (matching.some((item) => content(item) || item.sections?.length)) return [];
    const hint = Array.from(s.markdown.matchAll(prompt), (m) => m[1]).join(" ");
    return [{ heading: s.title, hint, removed: !matching.length, sponsor: key === "committee approval date" }];
  });
}
