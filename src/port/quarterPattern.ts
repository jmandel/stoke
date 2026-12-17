import { excludedSpace } from "./contentPolicy";
import { isTag } from "domhandler";
import { DomUtils, parseDocument } from "htmlparser2";
import { NS } from "../model";
import { withSpace } from "../forms/model";
import { asPattern, quarterSource, weekdays, dayKeys } from "../wiki/quarterPattern";

// Called only on the Confluence port's restriction-filtered pages. Preserve
// the available weekday/quarter checkboxes without inferring meetings or marks.
export function archivedQuarters(p: {
  id: string;
  space?: { key: string };
  version?: { number: number };
  body?: { storage?: { value?: string } };
}) {
  const source = p.body?.storage?.value;
  if (
    !source?.includes("confiform-field-definition") ||
    !/^\d+$/.test(p.id) ||
    !p.space?.key ||
    excludedSpace(p.space.key)
  )
    return;
  const doc = parseDocument(source, { xmlMode: true });
  const forms = DomUtils.findAll((e) => e.attribs["ac:name"] === "confiform", doc.children);
  const patterns: string[][] = [];
  for (const form of forms) {
    const slots: string[] = [];
    const fields = DomUtils.findAll((e) => e.attribs["ac:name"] === "confiform-field-definition", form.children);
    for (const field of fields) {
      const params = DomUtils.getChildren(field).filter(isTag);
      const get = (key: string) => params.find((e) => e.name === "ac:parameter" && e.attribs["ac:name"] === key);
      if (DomUtils.textContent(get("type") ?? []).trim() !== "checkbox_group") continue;
      const text = DomUtils.textContent(get("fieldLabel") ?? []).trim();
      if (!/\bQ\d+\b/i.test(text)) continue;
      const m =
        /^(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?)\s+Q([0-5])$/i.exec(
          text,
        );
      if (!m) return;
      slots.push(m[1].slice(0, 3).toLowerCase() + "-q" + m[2]);
    }
    if (slots.length) patterns.push(slots);
  }
  if (patterns.length !== 1) return;
  const layout = asPattern(p.id, patterns[0]);
  if (!layout) return;
  const id = "cf-quarters-" + p.id;
  return withSpace(
    {
      resourceType: "Questionnaire",
      id,
      url: NS + "/Questionnaire/" + id,
      version: String(p.version?.number ?? 1),
      identifier: [{ system: quarterSource, value: p.id }],
      title: p.space.key + " · " + layout.slots.length + " attendance options · cf-" + p.id,
      status: "retired",
      description:
        "Options from Composition/cf-" +
        p.id +
        ". These describe the available checkboxes. No meeting dates or attendance records were inferred.",
      item: layout.slots.map((linkId) => ({
        linkId,
        type: "boolean",
        text: weekdays[dayKeys.indexOf(linkId.slice(0, 3))] + " Q" + linkId.at(-1),
      })),
    },
    "cf-" + p.space.key.toLowerCase(),
  );
}
