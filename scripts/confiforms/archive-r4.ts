import { isTag } from "domhandler";
// Conversion of exported ConfiForms records. This never executes source macros,
// SQL lookups, validators, or mail rules. All generated forms are archival.
import { DomUtils, parseDocument } from "htmlparser2";
import { NS } from "../../src/model";
import { collectionId, hash } from "./source";
import { familyFor } from "./families";

export type Field = {
  name: string;
  title: string;
  type: string;
  required?: boolean;
  readOnly?: boolean;
  description?: string;
  dbField?: boolean;
  dbFieldConfig?: unknown;
  valuePairs?: { id: string; value: string }[];
};
export type Row = { id: string; created: string | null; answers: Record<string, string> };
export type Note = (reason: string, detail?: object) => void;
export type FileRef = { id?: string; version?: string; contentType?: string; title: string };
type Item = {
  linkId: string;
  text: string;
  type: string;
  required?: boolean;
  repeats?: boolean;
  readOnly?: boolean;
  answerOption?: { valueCoding: { code: string; display: string } }[];
  item?: Item[];
};
const timestamp = (x: string | null) => {
  if (!x || !/^-?\d{1,15}$/.test(x)) return;
  const iso = new Date(Number(x)).toISOString();
  if (/^\d{4}-/.test(iso)) return iso;
};
function clean(s: string) {
  return s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "\uFFFD").trim();
}
function code(value: string) {
  return value.trim().replace(/\s+/g, " ");
}
function textOf(f: Field) {
  return clean(f.title || "") || f.name;
}
const kind: Record<string, string> = {
  section: "display",
  infopanel: "display",
  text: "string",
  textarea: "text",
  comment: "text",
  html: "text",
  date: "date",
  datetime: "dateTime",
  time: "time",
  checkbox: "boolean",
  link: "url",
  select: "open-choice",
  radio_group: "open-choice",
  checkbox_group: "open-choice",
  multi: "open-choice",
  user: "reference",
  usersimple: "reference",
  file: "attachment",
  number: "decimal",
  auto: "string",
  calc: "string",
  hidden: "string",
};
function baseType(f: Field) {
  if (f.type === "number" && /phone|projectid/i.test(f.name)) return "string";
  return Object.hasOwn(kind, f.type) ? kind[f.type] : "text";
}

// The two encodings use <values><label>Label</label>ID</values> or
// <values><value label="Label">ID</value>...</values>. File attributes
// can also be sibling elements. Preserve order, including repeated values.
export function selections(raw: string) {
  if (!raw.trimStart().startsWith("<"))
    return [{ value: raw.trim(), label: "", id: "", version: "", contentType: "" }];
  const doc = parseDocument(raw, { xmlMode: true });
  const roots = doc.children.filter(isTag);
  if (!roots.length || doc.children.some((n) => !isTag(n) && DomUtils.textContent(n).trim()))
    throw Error("Invalid selection container");
  return roots.flatMap((root) => {
    if (root.name !== "values") throw Error("Unknown selection container");
    const values = root.children.filter(isTag).filter((x) => x.name === "value");
    if (
      values.length &&
      root.children.some((n) => (isTag(n) ? n.name !== "value" : DomUtils.textContent(n).trim()))
    )
      throw Error("Mixed selection container");
    return (values.length ? values : [root]).flatMap((el) => {
      const children = el.children.filter(isTag);
      if (children.some((c) => !["label", "id", "contentType", "version"].includes(c.name)))
        throw Error("Unexpected selection content");
      const get = (key: string) =>
        clean(
          el.attribs[key] ??
            children
              .filter((x) => x.name === key)
              .map((x) => DomUtils.textContent(x))
              .join("")
        );
      const value = clean(
        el.children
          .filter((n) => n.type === "text")
          .map((n) => DomUtils.textContent(n))
          .join("")
      );
      const label = get("label"),
        id = get("id"),
        version = get("version"),
        contentType = get("contentType");
      return value || label || id ? [{ value, label, id, version, contentType }] : [];
    });
  });
}
function scalar(type: string, raw: string) {
  const v = clean(raw);
  switch (type) {
    case "boolean":
      if (/^(true|false)$/.test(v)) return { valueBoolean: v === "true" };
      break;
    case "decimal":
      if (
        /^-?(0|[1-9]\d*)(\.\d+)?$/.test(v) &&
        v.length <= 15 &&
        Number.isFinite(+v) &&
        !String(+v).includes("e")
      )
        return { valueDecimal: +v };
      break;
    case "date":
    case "dateTime": {
      const iso = timestamp(v);
      if (iso) return type === "date" ? { valueDate: iso.slice(0, 10) } : { valueDateTime: iso };
      break;
    }
    case "time":
      if (/^\d+$/.test(v) && +v < 86400000)
        return {
          valueTime: new Date(+v)
            .toISOString()
            .slice(11, 23)
            .replace(/\.000$/, ""),
        };
      break;
    case "url":
      if (/^https?:\/\/[^\s<>"{}|\\^\x60]+$/i.test(v) && URL.canParse(v)) return { valueUri: v };
      break;
    case "reference":
      return { valueReference: { display: v } };
    case "text":
    case "string":
      return { valueString: v };
  }
}

// A schema is compiled over all copies of the same definition, never all
// responses to the family. Keep mixed-type source columns lossless as text.
export function compile(family: ReturnType<typeof familyFor>, fields: Field[], rows: Row[], note: Note) {
  const defs = new Map(fields.map((f) => [f.name, f]));
  if (defs.size !== fields.length || fields.some((f) => !f.name.trim())) throw Error("Invalid field names");
  const historical = new Set<string>(),
    mixed = new Set<string>();
  for (const row of rows)
    for (const [name, raw] of Object.entries(row.answers)) {
      if (!raw.trim() || name === "__useragent") continue;
      const f = defs.get(name);
      if (!f) {
        historical.add(name);
        continue;
      }
      const type = baseType(f);
      if (f.type === "captcha" || type === "open-choice" || type === "attachment") continue;
      if (!scalar(type, raw)) mixed.add(name);
    }
  for (const name of [...historical].sort()) {
    defs.set(name, { name, title: name, type: "text", readOnly: true });
    note("historical-field", { field: name });
  }
  const items: Item[] = [];
  const options = new Map<string, Map<string, string>>();
  const taken = new Set(defs.keys());
  for (const f of defs.values()) {
    if (f.type === "captcha") continue;
    if (!Object.hasOwn(kind, f.type)) note("unknown-field-type", { field: f.name, kind: f.type });
    const type = mixed.has(f.name) ? "text" : baseType(f);
    if (mixed.has(f.name)) note("mixed-values-as-text", { field: f.name });
    const it: Item = { linkId: f.name, text: textOf(f), type };
    if (type !== "display") {
      if (f.required) it.required = true;
      if (f.readOnly || ["hidden", "calc", "auto"].includes(f.type)) it.readOnly = true;
      if (["checkbox_group", "multi", "file"].includes(f.type)) it.repeats = true;
    }
    if (type === "open-choice") {
      const choices = new Map<string, string>();
      for (const pair of f.valuePairs ?? []) {
        const id = code(pair.id || ""),
          display = clean(pair.value || "");
        if (!id || !display) continue;
        if (choices.has(id) && choices.get(id) !== display) throw Error("Ambiguous choice code");
        choices.set(id, display);
      }
      options.set(f.name, choices);
      if (choices.size)
        it.answerOption = [...choices].map(([code, display]) => ({ valueCoding: { code, display } }));
    }
    if (f.description?.trim()) {
      const text = clean(f.description);
      if (type === "display") it.text += "\n" + text;
      else {
        let linkId = f.name + "-help";
        while (taken.has(linkId)) linkId += "-help";
        taken.add(linkId);
        it.item = [{ linkId, type: "display", text }];
      }
    }
    items.push(it);
  }
  // Even when item labels match, different lookups can admit different answers.
  // Keep query details outside FHIR.
  const version = hash([items, fields.filter((f) => f.dbField).map((f) => [f.name, f.dbFieldConfig])]);
  const url = NS + "/Questionnaire/cfm-" + family.slug;
  const questionnaire = {
    resourceType: "Questionnaire",
    id: "cfm-" + hash([url, version]),
    url,
    version,
    status: "retired",
    title: family.title,
    item: items,
  };
  const canonical = url + "|" + version;
  function convert(page: string, name: string, row: Row, warn: Note, file: (ref: FileRef) => void) {
    const collection = collectionId(page, name);
    const id = "cfm-" + hash([collection, row.id]);
    const authored = timestamp(row.created);
    if (!authored) warn("missing-created");
    const item = [];
    for (const it of items) {
      const k = it.linkId;
      if (!Object.hasOwn(row.answers, k) || !row.answers[k].trim()) continue;
      const raw = row.answers[k];
      if (clean(raw) !== raw.trim()) warn("non-fhir-control-character", { field: k });
      const f = defs.get(k)!;
      let answer: object[];
      if (it.type === "open-choice") {
        const vals = it.repeats ? selections(raw) : [{ value: clean(raw), label: "" }];
        const choices = options.get(k)!;
        answer = vals.map((v) => {
          const key = code(v.value),
            display = choices.get(key);
          if (v.label && display && v.label !== display) warn("historical-choice-label", { field: k });
          if (!key) return { valueString: v.label };
          if (!display && !v.label) warn("unlabelled-choice", { field: k });
          return {
            valueCoding: { code: key, ...(v.label || display ? { display: v.label || display } : {}) },
          };
        });
      } else if (it.type === "attachment") {
        answer = selections(raw).map((v) => {
          const title = v.value || v.label || v.id;
          file({ id: v.id, version: v.version, title, contentType: v.contentType });
          return { valueAttachment: { title, ...(v.contentType ? { contentType: v.contentType } : {}) } };
        });
      } else {
        const a = scalar(it.type, raw);
        if (!a) throw Error("Unconverted value for " + f.name);
        answer = [a];
      }
      if (answer.length) item.push({ linkId: k, text: it.text, answer });
    }
    // Refuse to silently discard a newly encountered source field.
    const populated = new Set(item.map((x) => x.linkId));
    for (const [key, value] of Object.entries(row.answers)) {
      if (!value.trim() || key === "__useragent" || defs.get(key)?.type === "captcha" || populated.has(key))
        continue;
      const f = defs.get(key);
      if (f && ["checkbox_group", "multi", "file"].includes(f.type) && !selections(value).length) continue;
      throw Error("Unaccounted source field " + key);
    }
    const blank = !item.length;
    if (blank) warn("no-substantive-answers");
    return {
      resourceType: "QuestionnaireResponse",
      id,
      identifier: { system: NS + "/identifier/" + collection, value: row.id },
      questionnaire: canonical,
      status: blank ? "in-progress" : "completed",
      ...(authored ? { authored } : {}),
      ...(blank ? {} : { item }),
    };
  }
  return { questionnaire, canonical, convert };
}
