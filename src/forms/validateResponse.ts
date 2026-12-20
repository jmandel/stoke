import {
  VALUE_KEY, applyCalculated, buildItems, enabledPath, fillEnv, stateFromResponse,
  optionAnswer, sameAnswer, validateState, valueKeyOf, walkItems, type Answer, type QItem, type QRItem, type Questionnaire, type QuestionnaireResponse,
} from "./model";
import { itemExpression, type LaunchContext } from "./sdc";

function validDate(value: unknown, withTime: boolean) {
  if (typeof value !== "string") return false;
  const [day, ...time] = value.split("T");
  if (!/^\d{4}(-(?:0[1-9]|1[0-2])(-\d{2})?)?$/.test(day)) return false;
  if (day.length === 10) {
    const date = new Date(day + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return false;
  }
  return !time.length || (withTime && day.length === 10 && time.length === 1 &&
    /^(?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(time[0]));
}

function cleanAnswer(d: QItem, a: Answer & { item?: QRItem[] }): Answer {
  const key = a && valueKeyOf(a);
  const choice = d.type === "choice" || d.type === "open-choice";
  if (!key || Object.keys(a).some(k => k !== key && k !== "item") ||
      !(key === VALUE_KEY[d.type] ||
        (choice && d.answerOption?.some(o => valueKeyOf(o) === key)) ||
        (choice && key === "valueString" && (d.type === "open-choice" || itemExpression(d, "answerExpression"))) ||
        (String(d.type) === "attachment" && key === "valueAttachment"))) {
    throw Error("Wrong answer type for " + d.linkId);
  }
  const v = a[key];
  const object = v && typeof v === "object" && !Array.isArray(v);
  function validValue() {
    switch (key) {
      case "valueBoolean": return typeof v === "boolean";
      case "valueDate": case "valueDateTime": return validDate(v, key === "valueDateTime");
      case "valueInteger": return Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;
      case "valueDecimal": return Number.isFinite(v);
      case "valueCoding": return object && typeof v.code === "string" && v.code.trim();
      case "valueReference": return object && typeof v.reference === "string" && v.reference.trim();
      case "valueAttachment": return object;
      default: return typeof v === "string" && v.trim();
    }
  }
  if (!validValue()) throw Error("Invalid answer for " + d.linkId);
  const item = cleanItems(d.item, a.item);
  // Use the form's display and code system for a selected option.
  const option = choice && !itemExpression(d, "answerExpression") && d.answerOption?.find(o => sameAnswer(a, optionAnswer(o)));
  const answer = option ? optionAnswer(option) : { [key]: v };
  return item.length ? { ...answer, item } : answer;
}

// Check structure before converting to flat state, which would merge duplicates
// and ignore unknown or misplaced fields.
function cleanItems(defs: QItem[] = [], items: QRItem[] = []): QRItem[] {
  if (!Array.isArray(items)) throw Error("Expected a list of response items");
  const seen = new Set<string>();
  return items.map(i => {
    const d = defs.find(x => x.linkId === i?.linkId);
    if (!d || d.type === "display") throw Error("Unexpected response item " + i?.linkId);
    const linkId = d.linkId;
    if (seen.has(linkId) && !(d.type === "group" && d.repeats)) throw Error("Duplicate item " + linkId);
    seen.add(linkId);
    if (d.type === "group") {
      if (i.answer !== undefined) throw Error("Unexpected answer for group " + linkId);
      return { linkId, item: cleanItems(d.item, i.item) };
    }
    if (i.item !== undefined) throw Error("Child questions require a parent answer for " + linkId);
    const answers = i.answer === undefined ? [] : i.answer;
    if (!Array.isArray(answers) || (!d.repeats && answers.length > 1)) throw Error("Invalid answer count for " + linkId);
    return { linkId, answer: answers.map(a => cleanAnswer(d, a)) };
  });
}

/** Validate a submission and return only the items safe to persist. */
export function validateResponse(q: Questionnaire, qr: QuestionnaireResponse, ctx: LaunchContext, partial = false) {
  const state = stateFromResponse(q, { ...qr, item: cleanItems(q.item, qr.item) });
  const supplied = Object.keys(state.answers);
  const calculated = new Set<string>();
  walkItems(q.item, d => { if (itemExpression(d, "calculatedExpression")) calculated.add(d.linkId); });
  // Caller-provided calculations must never seed a dependency or visibility check.
  for (const key of supplied) if (calculated.has(key.split("/").pop()!)) delete state.answers[key];
  const result = applyCalculated(q, state, ctx);
  const env = fillEnv(q, result, ctx);
  for (const key of supplied) {
    if (!enabledPath(q, key, result, new Set(), env)) throw Error("Unexpected answer for hidden question " + key);
  }
  const errors = validateState(q, result, env, { partial });
  if (errors.length) throw Error(errors[0].message);
  const items = buildItems(q, result, env);
  // Expressions can return typed answer objects. Apply the same wire checks to
  // them as to supplied answers, even on optional questions.
  if (calculated.size) cleanItems(q.item, items);
  return items.length ? items : undefined;
}
