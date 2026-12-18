import { isDeepStrictEqual as same } from "node:util";
import { canonicalOf, stateFromResponse, validateState, VALUE_KEY, valueKeyOf, valueOf } from "../forms/model";
import { isPageDocumentTemplate, isPageQuestionnaire } from "../forms/pageEligibility";
import { compositionToPage, sectionsToMarkdown } from "./model";
import { dataOn, sourceDocument, structuredSurrounding, structuredToSections, supportsDocument, wikiSchema } from "./structured";

// One invariant for draft checkpoints, direct FHIR writes and publication. The reader,
// indexing and freeform conversion must all agree on what the stored answers say.
export async function verifyDocument(resource: any, page: any, current: any, read: (path: string) => Promise<any>) {
  const source = sourceDocument(page);
  if (source !== sourceDocument(resource)) throw Error("The original document reference cannot change.");
  const data = dataOn(resource);
  const model = compositionToPage(resource);
  const text = sectionsToMarkdown(model.sections);
  if (!data) {
    if (/^<!-- (?:stoke-field |\/?stoke-document[ >])/m.test(text))
      throw Error("Convert the document to freeform before removing the answers.");
    return;
  }
  const prior = dataOn(page) ?? dataOn(current);
  const { qr, form, schema } = data;
  if (prior && (form !== prior.form || qr.questionnaire !== prior.qr.questionnaire))
    throw Error("Keep the original template version.");
  const partial = resource.status === "preliminary";
  if (qr.status !== (partial ? "in-progress" : "completed")) throw Error("The response status must match the page.");
  let q;
  if (schema) {
    const ref = model.fromTemplate;
    if (form !== "#page-schema" || !ref || !/^Composition\/[A-Za-z0-9.-]{1,64}\/_history\/\d+$/.test(ref))
      throw Error("Missing template version.");
    q = prior?.schema ?? wikiSchema(compositionToPage(await read(ref)));
    if (!same(q, schema)) throw Error("The page template changed.");
  } else {
    if (!/^[a-zA-Z0-9.-]{1,64}$/.test(form) || /^\.+$/.test(form)) throw Error("Invalid questionnaire reference.");
    q = await read("Questionnaire/" + form);
    if (!q || (!source && (!(prior ? isPageDocumentTemplate : isPageQuestionnaire)(q) || !supportsDocument(q))))
      throw Error("Choose a supported page template.");
    if (source && !prior) {
      const original = await read(source);
      if (!original || original.questionnaire !== qr.questionnaire) throw Error("The imported form version changed.");
    }
  }
  if (canonicalOf(q) !== qr.questionnaire) throw Error("The response must use the pinned questionnaire.");
  const fields = q.item.filter((f: any) => f.type !== "display");
  if (qr.item?.length !== fields.length) throw Error("Fields do not match the template.");
  for (const [index, f] of fields.entries()) {
    const i = qr.item[index],
      answers = i.answer ?? [];
    if (
      i.linkId !== f.linkId ||
      i.text !== (f.text || f.linkId) ||
      !Array.isArray(answers) ||
      (!f.repeats && answers.length > 1)
    )
      throw Error("Invalid field " + f.linkId);
    for (const a of answers) {
      const k = valueKeyOf(a),
        v = valueOf(a);
      if (!k || Object.keys(a).length !== 1 || v == null) throw Error("Invalid answer for " + i.text);
      const correct =
        k === VALUE_KEY[f.type] ||
        (f.type === "open-choice" && k === "valueString") ||
        (f.type === "choice" && f.answerOption?.some((o: any) => valueKeyOf(o) === k)) ||
        (f.type === "attachment" && k === "valueAttachment");
      const valid =
        k === "valueBoolean"
          ? typeof v === "boolean"
          : k === "valueDecimal" || k === "valueInteger"
            ? Number.isFinite(v)
            : k === "valueCoding" || k === "valueReference" || k === "valueAttachment"
              ? typeof v === "object" && !Array.isArray(v)
              : typeof v === "string";
      if (!correct || !valid) throw Error("Wrong answer type for " + i.text);
    }
  }
  const errors = validateState(q, stateFromResponse(q, qr), undefined, { partial });
  // Some legacy coded choices are no longer in the template. Only their original,
  // unchanged values may pass. No exemption applies to new or amended answers.
  if (errors.length) {
    const original = source ? await read(source) : undefined;
    for (const e of errors) {
      const old = original?.item?.find((i: any) => i.linkId === e.linkId)?.answer;
      if (!old || !same(old, qr.item.find((i: any) => i.linkId === e.linkId)?.answer)) throw Error(e.message);
    }
  }
  const sur = structuredSurrounding(model);
  const expected = structuredToSections(data, sur.before, sur.after);
  if (sectionsToMarkdown(expected) !== text)
    throw Error("Page text and structured answers differ. Edit the fields or convert to freeform.");
}
