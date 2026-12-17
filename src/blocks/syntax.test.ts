import { parsePageFormBlock } from "../wiki/pageForm";
import {parseQuarterBlock} from "../wiki/quarters";
import { parseMotion } from "../wiki/motion";
import { parseAttendance } from "../wiki/attendance";
import { expect, test } from "bun:test";
import { SYNTAX, dateFields, llmsPagesSyntax } from "./syntax";
import { DATE_WINDOWS } from "../query";
import { EMBED_KINDS, splitAsides, splitBlocks } from "./model";
import { PROP_TYPES } from "./properties";
import { LIST_KINDS, joinFields } from "./resolve";

const help = JSON.stringify(SYNTAX);
const agents = llmsPagesSyntax("https://stoke.test/fhir");

test("every list kind, with its fields and columns, is in the help page and the agents' section", () => {
  for (const k of EMBED_KINDS) {
    expect(help).toContain(`\`${k}\``);
    expect(agents).toContain(`\`${k}\``);
    for (const c of LIST_KINDS[k].columns) { expect(help).toContain(c.id); expect(agents).toContain(c.id); }
    for (const f of LIST_KINDS[k].fields) { expect(help).toContain(f.name); expect(agents).toContain(f.name); }
  }
});

test("count columns: the syntax, what each kind's row names and what a count can compare with it, in both", () => {
  for (const doc of [help, agents]) {
    expect(doc).toContain("count(<kind> where <query>)");
    expect(doc).toContain("as Name");
    for (const k of EMBED_KINDS) {
      for (const r of LIST_KINDS[k].row.refs) expect(doc).toContain(`row.${r.name}`);
      for (const f of joinFields(k)) expect(doc).toContain(`${f.name} (${f.type})`);
    }
  }
});

test("every property type is in both", () => {
  for (const t of PROP_TYPES) { expect(help).toContain(`\`${t}\``); expect(agents).toContain(`\`${t}\``); }
});

test("every fenced example parses as the block it shows", () => {
  for (const s of SYNTAX) for (const i of s.items) if (i.example?.startsWith("```")) {
    if (i.id === "prose-motion") expect(parseMotion(i.example)?.outcome).toBe("Proposed");
    else if (i.id === "prose-form") expect(parsePageFormBlock(i.example)?.response).toBe("QuestionnaireResponse/response-id");
    else if (i.id === "prose-collection") expect(parsePageFormBlock(i.example)?.collection).toBe("Basic/collection-id");
    else if (i.id === "prose-quarters") expect(parseQuarterBlock(i.example)?.session).toBe("2028-01-11-q2");
    else if (i.id === "prose-attendance") expect(parseAttendance(i.example)?.people.length).toBe(1);
    else if (i.id === "examples-code") {
      expect(splitBlocks(i.example).map(b => b.type)).toEqual(["md"]);
      expect(JSON.parse(i.example.split("\n").slice(1,-1).join("\n"))).toEqual({value:1, unit:"mg"});
    }
    else expect(splitBlocks(i.example).some((b) => b.type === "embed")).toBe(true);
  }
});

test("the side column ({aside}) and the limit line are in both, with the worked example", () => {
  for (const doc of [help, agents]) for (const c of ["{aside}", "section-display", "FHIR-I", "phone", "limit N"]) expect(doc).toContain(c);
  const ex = SYNTAX.flatMap((s) => s.items).find((i) => i.id === "prose-aside")!.example!;
  expect(splitAsides(ex).aside).toContain("## Co-Chairs");
});

test("time windows: the units, every window offered and every kind's date fields, in both", () => {
  for (const doc of [help, agents]) {
    for (const c of ["updated > -30d", "created > -7d", "h (hours)", "y (years"]) expect(doc).toContain(c);
    for (const [w] of DATE_WINDOWS) expect(doc).toContain(`\`${w}\``);
    for (const k of EMBED_KINDS) for (const f of dateFields(k)) expect(doc).toContain(f);
  }
  expect(dateFields("pages")).toContain("updated");
  expect(dateFields("issues")).toEqual(expect.arrayContaining(["created", "updated", "resolved", "due"]));
});

test("what an external link looks like is in both", () => {
  for (const doc of [help, agents]) for (const c of ["external", "confluence.hl7.org", "wiki.hl7.org", "jira.hl7.org"]) expect(doc).toContain(c);
});
