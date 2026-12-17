import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { marked } from "marked";
import { LLMS_SECTIONS, llmsFull, llmsShort, sectionUrl, type LlmsSection } from "../src/agent/llms";
import type { Scope } from "../src/agent/model";
import { parseScope } from "../src/agent/model";
import { guideBlocks, requiredSection } from "../src/agent/guideBlocks";

const root = resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const ctx = { publicUrl: "https://example.org", writable: ["Task"], githubEnabled: false, read: async () => undefined };

test("guide dependencies reject missing, empty and duplicate sections", () => {
  const parse = (s: string) => requiredSection("guide.md", s, "Forms");
  for (const invalid of ["## Form", "## Forms\n\n## Next\nBody", "## Forms\n<!-- TODO -->", "## Forms\nA\n## Forms\nB"])
    expect(() => parse(invalid)).toThrow("guide.md / Forms");
  const example = "~~~md\n## Sample\n~~~";
  expect(parse("## Forms\n" + example + "\n## Next\nBody")).toBe(example);
});

test("each registered section is served on its own and in the full guide", async () => {
  const full = await llmsFull(ctx);
  const short = await llmsShort(ctx);
  expect(full).not.toContain("does not compile:");
  expect(short).toContain(Object.keys(LLMS_SECTIONS).join(", "));
  for (const id of Object.keys(LLMS_SECTIONS) as LlmsSection[]) {
    const heading = "## " + LLMS_SECTIONS[id] + " [section=" + id + "]\n\n";
    const single = await llmsFull(ctx, id);
    const body = single.split("\n\n").slice(1, -1).join("\n\n").trim();
    expect(body.length, id).toBeGreaterThan(0);
    expect(full.includes(heading + body), id).toBe(true);
    expect(sectionUrl(ctx.publicUrl, id)).toBe(ctx.publicUrl + "/llms-full.txt?section=" + id);
  }
  for (const [id, source] of Object.entries(guideBlocks)) {
    expect((await llmsFull(ctx, id)).includes(source), id).toBe(true);
  }
  for (const doc of [full, short, read("src/agent/prompts.ts"), read("src/agent/analytics.ts")])
    for (const [,id] of doc.matchAll(/llms-full\.txt\?section=([\w-]+)/g))
      expect(Object.hasOwn(LLMS_SECTIONS, id), id).toBe(true);
});

test("every supported token scope has a documented, parseable example", () => {
  const examples = {
    form: "form:https://example.org/forms/test", draft: "draft:page",
    issue: "issue:a", "all-issues": "all-issues", issues: "issues:a,b", space: "space:group", account: "account",
  } satisfies Record<Scope["kind"], string>;
  for (const [kind, example] of Object.entries(examples)) {
    expect(kind).toBe(parseScope(example)!.kind);
    expect(guideBlocks["agent-tokens"]).toContain("| `" + kind + (kind === "account" || kind === "all-issues" ? "`" : ":"));
  }
});

test("documentation links resolve to repository files and headings", () => {
  const errors: string[] = [];
  const anchors = new Map<string, Set<string>>();
  const files = ["README.md", "TRACKER.md", ...new Bun.Glob("docs/**/*.md").scanSync({cwd: root})];
  for (const file of files) {
    const ids = new Set<string>();
    anchors.set(resolve(root,file), ids);
    for (const token of marked.lexer(read(file))) {
      if (token.type !== "heading") continue;
      const base = token.text.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-");
      let id = base;
      for (let n = 1; ids.has(id); n++) id = base + "-" + n;
      ids.add(id);
    }
  }
  for (const file of files) {
    marked.walkTokens(marked.lexer(read(file)), token => {
      if (token.type !== "link" && token.type !== "image") return;
      const href = token.href;
      if (/^(?:[a-z]+:|\/)/i.test(href)) return;
      const [path, fragment] = href.split("#");
      const target = resolve(root, path ? dirname(file) : ".", path ? decodeURIComponent(path.split("?")[0]) : file);
      if (!existsSync(target) || (fragment && anchors.has(target) && !anchors.get(target)!.has(decodeURIComponent(fragment))))
        errors.push(file + " → " + href);
    });
  }
  expect(errors).toEqual([]);
});

test("community proposal uses FHIR R4 examples for issue assignment and account repair", async () => {
  const { validateResource } = await import("../src/engine/wire");
  const examples = marked.lexer(read("docs/community-model.md")).flatMap(token =>
    token.type === "code" && token.lang === "json" ? [JSON.parse(token.text)] : []);
  for (const resource of examples) validateResource(resource);
  const requests = examples.filter(r => r.resourceType === "Parameters");
  const answers = requests.map(r => r.parameter.find((p:any) => p.name === "questionnaireResponse")?.resource);
  for (const form of answers) {
    expect(form?.resourceType).toBe("QuestionnaireResponse");
    expect(form?.status).toBe("completed");
    expect(form?.questionnaire).toMatch(/\|[0-9]+$/);
  }
  const references = answers.flatMap(form => form.item.flatMap((item:any) =>
    item.answer.flatMap((a:any) => a.valueReference ? [a.valueReference.reference] : [])));
  expect(references.some(r => r.startsWith("Organization/"))).toBe(true);
  expect(references.filter(r => /^Practitioner\/[^/]+\/_history\/.+/.test(r))).toHaveLength(2);
  expect(examples.some(r => r.resourceType === "OperationOutcome" && r.issue[0].code === "conflict")).toBe(true);
});
