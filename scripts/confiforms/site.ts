// Project the replay before serializing either site package. Public FHIR reads
// include fields that a particular wiki list or table might not display.
import assert from "node:assert/strict";
import { publicText } from "../public-text";

import config from "../../deploy/ingestion.json";

export function formsPolicy(site: "woodear" | "stoke") {
  const settings = config.sites[site];
  assert(settings, "Unknown form import site");
  const { forms } = settings;
  assert(
    ["displayed", "readable"].includes(forms.answers) && ["public-archive", "none"].includes(forms.redact),
    "Unknown forms policy",
  );
  if (settings.audience === "public")
    assert(forms.redact === "public-archive" && forms.answers === "displayed", "Unsafe public forms policy");
  return forms;
}

// These are temporary merge inputs. Preserve Markdown mentions and block IDs.
export function publicContext(text: string) {
  return publicText(text).replace(/(?:mailto:)?[\w.+-]+(?:@|%40)[\w.-]+\.[a-z]{2,}/gi, redacted);
}
const redacted = "REDACTED";
const contact =
  /email|phone|contactnumber|username|addionalvoterecipients|password|passcode|accesscode|apikey|clientsecret|fax/i;
const contactLabel =
  /\b(?:e[- ]?mail|phone|telephone|mobile|fax|user ?name|password|passcode|access code|dial[- ]?in|meeting id)\b/i;
const privateLink =
  /(?:zoom\.us|webex\.com|teams\.microsoft\.com|meet\.google\.com|gotomeeting\.com)\/|(?:[?&]|&amp;|%3f|%26)(?:pwd|pass(?:word|code)?|client[_-]?secret|api[_-]?key|access[_-]?token|token|signature|sig|key)(?:=|%3d)|\/display\/~|\/secure\/ViewProfile\.jspa\?|@|%40/i;

export function scrub(text: string) {
  // The published readiness checklist can contain serialized ConfiForms
  // comments. Keep comment text, never the nested source account names.
  text = text
    .replace(/<user>[^<]*<\/user>/gi, "<user>REDACTED</user>")
    .replace(/(\buser\s*=\s*)(["'])[^"']*\2/gi, '$1"REDACTED"');
  // Page IDs, ISO dates and attachment timestamps can resemble phone numbers.
  // Never run the free-text telephone matcher across a URL.
  return publicText(text)
    .split(/(https?:\/\/[^\s<>"']+)/gi)
    .map((part, n) => (n % 2 ? (privateLink.test(part) ? redacted : part) : scrubProse(part)))
    .join("");
}

function scrubProse(text: string) {
  return text
    .replace(/(?:mailto:)?[^\s<>,"'();]*(?:@|%40|&#(?:64|x40);|\[at\]|\(at\))[^\s<>,"'();]*/gi, redacted)
    .replace(/\b[\w.+-]+[ \t]+at[ \t]+(?!www\.)[\w-]+\.(?:org|edu|gov|net|com)\b/gi, redacted)
    .replace(
      /(?:\b(?:meeting id|pin|access code|passcode|dial[- ]?in|conference id)\b\s*[:=#]?\s*)[\d -]{4,}\d/gi,
      redacted,
    )
    .replace(
      /(?<![\w/])(?:\+\d(?:[ .()-]*\d){7,14}|(?:1[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]?\d{3}[ .-]?\d{4})(?!\d)/g,
      redacted,
    );
}

function projectAnswer(a: any, conceal: boolean) {
  if (a.valueAttachment) return { valueAttachment: { title: redacted } };
  // ConfiForms users are raw account names in display-only References.
  if (a.valueReference) return { valueReference: { display: redacted } };
  if (conceal) return { valueString: redacted };
  if (typeof a.valueString === "string") return { valueString: scrub(a.valueString) };
  if (a.valueUri) return privateLink.test(a.valueUri) ? { valueString: redacted } : a;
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
    ...(extension && { extension }),
    ...(subject && { subject: { reference: subject.reference, ...(subject.display && {display:scrub(subject.display)}) } }),
    ...(r.item && {
      item: r.item.map(({ linkId, text, answer }: any) => {
        const conceal =
          hiddenFields.includes(linkId) || contact.test(linkId.replace(/[^a-z]/gi, "")) || contactLabel.test(text);
        return {
          linkId,
          ...(text && { text: scrub(text) }),
          answer: answer.map((a: any) => projectAnswer(a, conceal)),
        };
      }),
    }),
  };
}
