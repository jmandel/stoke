import {
  VALUE_KEY, calculateFrom, buildItems, enabledPath, fillEnv, stateFromResponse,
  optionAnswer, sameAnswer, validateState, valueKeyOf, walkItems, type Answer, type QItem, type QRItem, type Questionnaire, type QuestionnaireResponse,
} from "./model";
import { itemExpression, type LaunchContext } from "./sdc";

/** Why a response was refused, with the question at fault where there is one. */
export interface ResponseProblem { linkId?: string; message: string }
class ResponseError extends Error {
  constructor(message: string, readonly linkId?: string) { super(message); }
}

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
    throw new ResponseError("Wrong answer type for " + d.linkId, d.linkId);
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
  if (!validValue()) throw new ResponseError("Invalid answer for " + d.linkId, d.linkId);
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
    if (!d || d.type === "display") throw new ResponseError("Unexpected response item " + i?.linkId, i?.linkId);
    const linkId = d.linkId;
    if (seen.has(linkId) && !(d.type === "group" && d.repeats)) throw new ResponseError("Duplicate item " + linkId, linkId);
    seen.add(linkId);
    if (d.type === "group") {
      if (i.answer !== undefined) throw new ResponseError("Unexpected answer for group " + linkId, linkId);
      return { linkId, item: cleanItems(d.item, i.item) };
    }
    if (i.item !== undefined) throw new ResponseError("Child questions require a parent answer for " + linkId, linkId);
    const answers = i.answer === undefined ? [] : i.answer;
    if (!Array.isArray(answers) || (!d.repeats && answers.length > 1)) throw new ResponseError("Invalid answer count for " + linkId, linkId);
    return { linkId, answer: answers.map(a => cleanAnswer(d, a)) };
  });
}

/**
 * Whether one question takes these answers: their type, how many there are, and every limit it puts on
 * a value (its choices, length, web address). Choices that are worked out elsewhere aren't checked.
 */
export function answersFit(d: QItem, answers: Answer[]): boolean {
  try {
    cleanItems([d], [{ linkId: d.linkId, answer: answers }]);
  } catch {
    return false;
  }
  // The question by itself: whether it is shown or required depends on the rest of the form.
  const { extension: _e, enableWhen: _w, item: _i, answerOption, ...alone } = d;
  const question: QItem = { ...alone, ...(itemExpression(d, "answerExpression") ? {} : { answerOption }) };
  const form: Questionnaire = { resourceType: "Questionnaire", status: "active", item: [question] };
  return !validateState(form, { answers: { [d.linkId]: answers }, groups: {} }, undefined, { partial: true }).length;
}

function check(q: Questionnaire, qr: QuestionnaireResponse, ctx: LaunchContext, partial: boolean): { items?: QRItem[]; problems: ResponseProblem[] } {
  const state = stateFromResponse(q, { ...qr, item: cleanItems(q.item, qr.item) });
  const submitted = { ...state.answers };
  const calculated = new Set<string>();
  walkItems(q.item, d => { if (itemExpression(d, "calculatedExpression")) calculated.add(d.linkId); });
  // Caller-provided calculations must never seed a dependency or visibility check.
  for (const key of Object.keys(submitted)) if (calculated.has(key.split("/").pop()!)) delete state.answers[key];
  // What was sent for a calculated question says only which of its answers each child belongs to.
  const { state: result, occurrences } = calculateFrom(q, state, ctx, submitted);
  const env = fillEnv(q, result, ctx);
  for (const key of Object.keys(occurrences)) {
    if (!enabledPath(q, key, result, new Set(), env)) {
      throw new ResponseError("Unexpected answer for hidden question " + key, key.split("/").pop());
    }
  }
  const problems = validateState(q, result, env, { partial });
  if (problems.length) return { problems };
  const items = buildItems(q, result, env);
  // Expressions can return typed answer objects. Apply the same wire checks to
  // them as to supplied answers, even on optional questions.
  if (calculated.size) cleanItems(q.item, items);
  return { items: items.length ? items : undefined, problems };
}

/** Validate a submission and return only the items safe to persist. */
export function validateResponse(q: Questionnaire, qr: QuestionnaireResponse, ctx: LaunchContext, partial = false) {
  const { items, problems } = check(q, qr, ctx, partial);
  if (problems.length) throw Error(problems[0].message);
  return items;
}

/** The same rules as `validateResponse`, reporting every problem found instead of throwing the first. */
export function responseProblems(q: Questionnaire, qr: QuestionnaireResponse, ctx: LaunchContext, partial = false): ResponseProblem[] {
  try {
    return check(q, qr, ctx, partial).problems;
  } catch (e) {
    return [{ message: (e as Error)?.message ?? "Form validation failed", linkId: e instanceof ResponseError ? e.linkId : undefined }];
  }
}
