// Project ConfiForms replay for a target site directly in memory. Public FHIR
// reads include fields that a particular wiki list or table might not display.
import assert from "node:assert/strict";
import {
  CONTACT_FIELD_RE,
  CONTACT_LABEL_RE,
  PRIVATE_LINK_RE,
  REDACTED,
  formsPolicy,
  publicContext,
  scrub,
} from "../../src/port/sitePolicy";

export { formsPolicy, publicContext, scrub };

function scrubExtension(ext: any): any {
  if (!ext || typeof ext !== "object") return ext;
  const out: Record<string, any> = { url: ext.url };
  for (const [k, v] of Object.entries(ext)) {
    if (k === "url") continue;
    if (k === "extension" && Array.isArray(v)) {
      out.extension = v.map(scrubExtension);
    } else if (k === "valueString" && typeof v === "string") {
      out.valueString = scrub(v);
    } else if (k === "valueMarkdown" && typeof v === "string") {
      out.valueMarkdown = scrub(v);
    } else if ((k === "valueUri" || k === "valueUrl" || k === "valueCanonical") && typeof v === "string") {
      if (PRIVATE_LINK_RE.test(v.trim())) out.valueString = REDACTED;
      else out[k] = v;
    } else if (k === "valueReference" && v && typeof v === "object") {
      const ref = v as Record<string, any>;
      out.valueReference = {
        ...(typeof ref.reference === "string" ? { reference: ref.reference } : {}),
        ...(typeof ref.display === "string" ? { display: scrub(ref.display) } : {}),
      };
    } else if (k === "valueAttachment") {
      out.valueAttachment = { title: REDACTED };
    } else if (k === "valueContactPoint" && v && typeof v === "object") {
      const cp = v as Record<string, any>;
      out.valueContactPoint = { ...(cp.system ? { system: cp.system } : {}), value: REDACTED };
    } else if (k === "valueCoding" && v && typeof v === "object") {
      const c = v as Record<string, any>;
      out.valueCoding = {
        ...(typeof c.system === "string" ? { system: c.system } : {}),
        ...(typeof c.code === "string" ? { code: scrub(c.code) } : {}),
        ...(typeof c.display === "string" ? { display: scrub(c.display) } : {}),
      };
    } else if (/^value(Date(Time)?|Time|Boolean|Decimal|Integer|Code|PositiveInt|UnsignedInt)$/.test(k)) {
      out[k] = v;
    } else {
      out.valueString = REDACTED;
    }
  }
  return out;
}

function projectAnswer(a: any, conceal: boolean) {
  if (a.valueAttachment) return { valueAttachment: { title: REDACTED } };
  // ConfiForms users are raw account names in display-only References.
  if (a.valueReference) return { valueReference: { display: REDACTED } };
  if (conceal) return { valueString: REDACTED };
  if (typeof a.valueString === "string") return { valueString: scrub(a.valueString) };
  if (a.valueUri) return PRIVATE_LINK_RE.test(String(a.valueUri).trim()) ? { valueString: REDACTED } : a;
  if (a.valueCoding) {
    const { code, display } = a.valueCoding;
    return { valueCoding: { code: scrub(code), ...(display && { display: scrub(display) }) } };
  }
  assert(
    Object.keys(a).length === 1 && /^(valueDate(Time)?|valueTime|valueBoolean|valueDecimal)$/.test(Object.keys(a)[0]),
    "Unexpected ConfiForms answer type",
  );
  return a;
}

export function siteResource(r: any, site: "stoke" | "woodear", hiddenFields: string[] = []): any {
  if (formsPolicy(site).redact === "none") return r;
  // Basic is assembled solely from converter IDs, a family title and fixed policy.
  if (r.resourceType === "Basic") return r;
  if (r.resourceType === "Questionnaire") {
    // Only the converter's question text, help and choice labels can carry
    // natural language. Keep canonical URLs, versions and link IDs unchanged.
    const question = (i: any): any => ({
      ...i,
      text: scrub(i.text),
      ...(i.item && { item: i.item.map(question) }),
      ...(i.answerOption && { answerOption: i.answerOption.map((a: any) => projectAnswer(a, false)) }),
    });
    return { ...r, title: scrub(r.title), item: r.item.map(question) };
  }
  assert(r.resourceType === "QuestionnaireResponse" && r.id && r.identifier?.system, "Missing form identity");
  const { resourceType, id, questionnaire, status, authored, subject, extension } = r;
  return {
    resourceType,
    id,
    questionnaire,
    status,
    identifier: { system: r.identifier.system, value: id },
    ...(authored && { authored }),
    ...(extension && { extension: extension.map(scrubExtension) }),
    ...(subject && {
      subject: { reference: subject.reference, ...(subject.display && { display: scrub(subject.display) }) },
    }),
    ...(r.item && {
      item: r.item.map(({ linkId, text, answer }: any) => {
        const conceal =
          hiddenFields.includes(linkId) ||
          CONTACT_FIELD_RE.test(linkId.replace(/[^a-z]/gi, "")) ||
          CONTACT_LABEL_RE.test(text);
        return {
          linkId,
          ...(text && { text: scrub(text) }),
          answer: answer.map((a: any) => projectAnswer(a, conceal)),
        };
      }),
    }),
  };
}
