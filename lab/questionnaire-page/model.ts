import * as Y from "yjs";

const md = (linkId: string, text: string, initial: string, required = false) => ({
  linkId,
  text,
  type: "text",
  required,
  extension: [{ url: "https://stoke.exe.xyz/fhir/StructureDefinition/answer-format", valueCode: "markdown" }],
  initial: [{ valueString: initial }],
});
const reference = (linkId: string, text: string, kind: string, options: string[]) => {
  const answerOption = options.map((display, index) => ({
    ...(index === 0 ? { initialSelected: true } : {}),
    valueReference: { display, reference: kind + "/" + display.toLowerCase().replaceAll(" ", "-") },
  }));
  return { linkId, text, type: "reference", required: true, answerOption };
};
export const questionnaire = {
  resourceType: "Questionnaire",
  id: "ig-proposal",
  title: "FHIR IG proposal",
  status: "active",
  url: "urn:uuid:70c14b01-ae42-417f-8282-da324d5a0355",
  version: "1",
  item: [
    {
      linkId: "title",
      type: "string",
      text: "Guide title",
      required: true,
      initial: [{ valueString: "SMART Imaging Access" }],
    },
    {
      linkId: "project",
      type: "group",
      text: "Project",
      item: [
        reference("sponsor", "Sponsoring group", "Organization", [
          "FHIR Infrastructure",
          "Imaging Integration",
          "Patient Care",
          "Security",
        ]),
        reference("lead", "Publishing lead", "Practitioner", ["Sam Rivera", "Alex Kim", "Nora Singh", "Theo Brooks"]),
        { linkId: "review", type: "date", text: "Target review", initial: [{ valueDate: "2027-01-25" }] },
      ],
    },
    md(
      "scope",
      "Scope of coverage",
      "This guide describes how a SMART app can discover and retrieve imaging studies across health systems. A patient should be able to **open a study** without carrying a disc between clinics.",
      true,
    ),
    md(
      "plans",
      "Implementation plans",
      "Test the same workflow with two independent imaging archives.\n\n- Launch from a patient chart\n- Find the most recent study\n- Open the images in a diagnostic viewer",
      true,
    ),
    md(
      "related",
      "Related specifications",
      "Use **FHIR ImagingStudy** for discovery and DICOMweb for image access. Confirm how the viewer receives authorization.",
    ),
  ],
};
export type Field = {
  linkId: string;
  text: string;
  type: string;
  required?: boolean;
  item?: Field[];
  initial?: any[];
  answerOption?: { valueReference: { reference: string; display: string } }[];
};
export const items: Field[] = questionnaire.item;
export const fields = items.flatMap((x) => x.item ?? [x]);
export const isText = (f: Field) => f.type === "text" || f.type === "string";
export type Values = Record<string, string>;
export function valuesOf(qr: any): Values {
  const data: Values = {};
  for (const item of qr.item.flatMap((x: any) => x.item ?? [x])) {
    const a = item.answer?.[0];
    data[item.linkId] = a?.valueReference?.reference ?? a?.valueString ?? a?.valueDate ?? "";
  }
  return data;
}
export const initial = Object.fromEntries(
  fields.map((f) => {
    const a = f.initial?.[0] ?? f.answerOption?.[0];
    return [f.linkId, a?.valueReference?.reference ?? a?.valueString ?? a?.valueDate ?? ""];
  }),
) as Values;
export const readValues = (doc: Y.Doc, typed: Values): Values =>
  Object.fromEntries(fields.map((f) => [f.linkId, isText(f) ? doc.getText(f.linkId).toString() : typed[f.linkId]]));
export const label = (f: Field, value: string) =>
  f.answerOption?.find((x) => x.valueReference.reference === value)?.valueReference.display ?? value;
export function invalid(f: Field, value: string) {
  if (!value.trim()) return !!f.required;
  if (f.type === "date")
    return (
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value
    );
  if (f.type === "reference") return !f.answerOption?.some((x) => x.valueReference.reference === value);
  return false;
}
export function response(id: string, values: Values, revision: number, published = false) {
  function entry(f: Field): any {
    const { linkId, text } = f;
    if (f.item) return { linkId, text, item: f.item.map(entry) };
    const value = values[linkId];
    if (!value) return { linkId, text };
    const a =
      f.type === "reference"
        ? { valueReference: f.answerOption!.find((x) => x.valueReference.reference === value)!.valueReference }
        : f.type === "date"
          ? { valueDate: value }
          : { valueString: value };
    return { linkId, text, answer: [a] };
  }
  return {
    resourceType: "QuestionnaireResponse",
    id,
    meta: { versionId: String(revision) },
    questionnaire: questionnaire.url + "|" + questionnaire.version,
    status: published ? "completed" : "in-progress",
    item: items.map(entry),
  };
}
