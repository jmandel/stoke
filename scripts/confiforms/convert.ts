import { NS } from "../../src/model";

import { collectionId, family, hash, type Form } from "./source";

export const ref = (reference: string) => ({ reference });
export const sourceId = (id: string) => "DocumentReference/cfm-page-" + id;
const types: Record<string, string> = {
  text: "string",
  textarea: "text",
  date: "date",
  datetime: "dateTime",
  time: "time",
  number: "decimal",
  user: "reference",
  link: "url",
  checkbox: "boolean",
  checkbox_group: "choice",
  multi: "choice",
  radio_group: "choice",
  select: "choice",
  section: "display",
  comment: "display",
  html: "display",
  file: "attachment",
  dbselect: "string",
  calc: "string",
  auto: "string",
};

function options(raw: string) {
  const match = /^(?:false|true)\[([\s\S]+)\]$/.exec(raw);
  if (!match) return;
  const parts = match[1].trim().replace(/\|$/, "").split("|");
  const seen = new Set<string>(),
    result = [];
  for (const p of parts) {
    const at = p.indexOf("="),
      code = p.slice(0, at).trim(),
      display = p.slice(at + 1).trim();
    if (at < 1 || !/^\S+(?: \S+)*$/.test(code) || !display || seen.has(code)) return;
    seen.add(code);
    result.push({ valueCoding: { code, display } });
  }
  return result;
}

export function definition(f: Form) {
  const review: string[] = [],
    names = new Set<string>(),
    held = new Set<string>();
  for (const { fieldName } of f.fields) {
    if (!fieldName || names.has(fieldName)) throw Error("Invalid field key on " + f.page.id);
    names.add(fieldName);
  }
  const archiveOnly = f.fields
    .filter((v) => v.type === "captcha" || v.type === "hidden")
    .map((v) => v.fieldName);
  const items = f.fields
    .filter((v) => !archiveOnly.includes(v.fieldName))
    .map((v) => {
      const linkId = v.fieldName;
      let type = Object.hasOwn(types, v.type) ? types[v.type] : "string";
      if (
        !Object.hasOwn(types, v.type) ||
        ["dbselect", "calc", "auto", "html", "file", "section"].includes(v.type)
      )
        review.push("review-" + v.type);
      if (v.validation) review.push("custom-validation");
      if (v.restrictions || v.editRestrictions) review.push("field-access");
      const choices = type === "choice" ? options(v.values) : undefined;
      if (type === "choice" && !choices) {
        review.push("option-format");
        type = "string";
      }
      const it: any = { linkId, type, text: v.fieldLabel || linkId };
      if (type === "string" && v.type !== "text") {
        held.add(linkId);
        it.readOnly = true;
      }
      if (type !== "display" && v.required === "true") it.required = true;
      if (choices) it.answerOption = choices;
      if (type === "choice" && ["checkbox_group", "multi"].includes(v.type)) it.repeats = true;
      if (v.fieldDescription) {
        if (type === "display") it.text += "\n" + v.fieldDescription;
        else {
          let helpId = linkId + "-help";
          while (names.has(helpId)) helpId += "-help";
          names.add(helpId);
          it.item = [{ linkId: helpId, type: "display", text: v.fieldDescription }];
        }
      }
      return it;
    });
  const byId = new Map(items.map((q) => [q.linkId, q]));
  let translated = 0;
  // Only infer length/required when both the predicate and target agree.
  for (const r of f.rules) {
    if (r.action !== "Validation rule") continue;
    if (
      r.condition === r.actionFieldName + ":[empty]" &&
      byId.has(r.actionFieldName) &&
      byId.get(r.actionFieldName).type !== "display" &&
      !r.onUserActionOnly
    ) {
      byId.get(r.actionFieldName).required = true;
      translated++;
      continue;
    }
    const match = /^([A-Za-z0-9_-]+)\.asCount:>([1-9]\d{0,6})$/.exec(r.condition || "");
    const item = match && byId.get(match[1]);
    if (
      match &&
      item &&
      match[1] === r.actionFieldName &&
      ["string", "text"].includes(item.type) &&
      !item.maxLength
    ) {
      item.maxLength = Number(match[2]);
      translated++;
    }
  }
  if (translated !== f.rules.length) review.push("unmapped-rule");
  if (f.actions.length) review.push("automation-disabled");
  // The same family can reuse an identical schema. Never combine collections.
  const kind = family(f);
  const title =
    kind === "discussion registration"
      ? "Participation and discussion topics"
      : f.name === "STUExtensionRequest"
        ? "Publication extension request"
        : f.page.title;
  const signature = hash([
    kind,
    title,
    items,
    f.fields.map(({ values, extras, validation }) => [values, extras, validation]),
    f.rules,
  ]);
  const id = "cfm-" + signature;
  const q = {
    resourceType: "Questionnaire",
    id,
    url: NS + "/Questionnaire/" + id,
    version: "1",
    status: "retired",
    title,
    item: items,
  };
  // Identical questionnaires can be reused. Entry IDs are local to one source form.
  const collection = collectionId(f.page.id, f.name);
  const identifierSystem = NS + "/identifier/" + collection;
  return {
    q,
    collection,
    identifierSystem,
    archiveOnly,
    held,
    kind,
    translated,
    review: [...new Set(review)],
  };
}

export type Entry = {
  pageId: string;
  formName: string;
  id: string;
  fields: Record<string, unknown>;
  authored?: string;
  author?: string;
  subject?: string;
};
function answer(q: any, v: unknown): any {
  switch (q.type) {
    case "boolean":
      if (typeof v === "boolean") return { valueBoolean: v };
      break;
    case "choice": {
      const found = q.answerOption.find((o: any) => o.valueCoding.code === String(v));
      if (found) return found;
      break;
    }
    case "decimal":
      if (typeof v === "number" && Number.isFinite(v)) return { valueDecimal: v };
      break;
    case "reference":
      if (typeof v === "string" && /^Practitioner\/[a-zA-Z0-9.-]{1,64}$/.test(v))
        return { valueReference: ref(v) };
      break;
    case "string":
    case "text":
      if (typeof v === "string" && v.trim()) return { valueString: v };
      break;
    case "url":
      if (typeof v === "string" && /^https?:\/\/[^\s]+$/.test(v)) return { valueUri: v };
      break;
    case "date":
      if (
        typeof v === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(v) &&
        Number.isFinite(Date.parse(v)) &&
        new Date(v).toISOString().slice(0, 10) === v
      )
        return { valueDate: v };
      break;
    case "dateTime":
      if (typeof v === "string" && validTime(v)) return { valueDateTime: v };
      break;
    case "time":
      if (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(v)) return { valueTime: v };
      break;
  }
}
const validTime = (s: string) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s));

// Stage an entire answer set or hold the entire entry. Preserve the original
// JSON independently, including absent, null and empty answers.
export function response(row: Entry, schema: ReturnType<typeof definition>) {
  const { q, collection, identifierSystem, held, archiveOnly } = schema;
  if (collectionId(row.pageId, row.formName) !== collection) throw Error("Response belongs to another form");
  const item = [],
    unresolved: string[] = [];
  for (const [linkId, val] of Object.entries(row.fields)) {
    // The private evidence retains the original entry, including non-question fields.
    if (archiveOnly.includes(linkId)) continue;
    const field = q.item.find((x) => x.linkId === linkId);
    const values = Array.isArray(val) ? val : [val];
    if (!field || held.has(linkId) || !values.length || (!field.repeats && values.length > 1)) {
      unresolved.push(linkId);
      continue;
    }
    const answers = values.map((v) => answer(field, v));
    if (answers.some((a) => !a)) {
      unresolved.push(linkId);
      continue;
    }
    item.push({ linkId, text: field.text, answer: answers });
  }
  if (!item.length) unresolved.push("no-answers");
  for (const x of [row.author, row.subject])
    if (x !== undefined && !/^Practitioner\/[a-zA-Z0-9.-]{1,64}$/.test(x)) unresolved.push("person");
  if (row.authored !== undefined && !validTime(row.authored)) unresolved.push("authored");
  if (unresolved.length) return { unresolved };
  return {
    unresolved,
    resource: {
      resourceType: "QuestionnaireResponse",
      id: "cfm-" + hash([collection, row.id]),
      questionnaire: q.url + "|1",
      status: "completed",
      identifier: { system: identifierSystem, value: row.id },
      ...(row.author && { author: ref(row.author) }),
      ...(row.subject && { subject: ref(row.subject) }),
      ...(row.authored && { authored: row.authored }),
      ...(item.length && { item }),
    },
  };
}
