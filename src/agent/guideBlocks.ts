import { Lexer } from "marked";
import workflows from "../../docs/workflows.md" with { type: "text" };
import design from "../../docs/fhir-design.md" with { type: "text" };
import security from "../../docs/security-model.md" with { type: "text" };
import type { LlmsSection } from "./llms-sections";

// Capture whole Markdown sections, including tables and subheadings. A heading
// inside a fenced example must never start or end a block.
export function requiredSection(source: string, markdown: string, heading: string) {
  const tokens = Lexer.lex(markdown);
  const matches = tokens.flatMap((token, i) =>
    token.type === "heading" && token.depth === 2 && token.text === heading ? [i] : []);
  const label = source + " / " + heading;
  if (matches.length !== 1) throw Error(label + " needs exactly one level-two heading");
  const body: string[] = [];
  for (const token of tokens.slice(matches[0] + 1)) {
    if (token.type === "heading" && token.depth <= 2) break;
    if (token.type !== "html" || !token.text.trim().startsWith("<!--")) body.push(token.raw);
  }
  const text = body.join("").trim();
  if (!text) throw Error(label + " has no guide content");
  return text;
}

const sources = {
  issues: [ "workflows.md", "Who can change FHIR feedback?" ],
  workflows: [ "workflows.md", "Record a vote from published minutes" ],
  "create-issue": [ "workflows.md", "Create an issue" ],
  architecture: [ "fhir-design.md", "Architecture" ],
  mapping: [ "fhir-design.md", "Resource mappings" ],
  forms: [ "fhir-design.md", "Forms" ],
  limits: [ "fhir-design.md", "Query limits" ],
  "agent-tokens": [ "security-model.md", "What an agent can change" ],
  "write-rules": [ "security-model.md", "Which changes are allowed?" ],
} as const satisfies Partial<Record<LlmsSection, readonly [string, string]>>;

const files = { "workflows.md": workflows, "fhir-design.md": design, "security-model.md": security };
export const guideBlocks = Object.fromEntries(Object.entries(sources).map(([key, [file, heading]]) => {
  const text = requiredSection(file, files[file], heading);
  return [key, text];
})) as Record<keyof typeof sources, string>;
