import { canonicalOf, type Questionnaire, type QuestionnaireResponse } from "../forms/model";
import { collectionOf, responseCollection, isSharedDocument } from "../forms/collection";

// Markdown is editable by users. Only relative resource references are allowed.
// The server authorizes the placement and every subsequent FHIR request.
export interface PageFormBlock {
  response?: string;
  collection?: string;
  view: "answer" | "list" | "table" | "history" | "register" | "inline" | "definition" | "unavailable";
  columns?: string[];
  preferred?: string;
}

function reference(value: unknown, type: string) {
  if (typeof value !== "string" || !value.startsWith(type + "/")) return false;
  const id = value.slice(type.length + 1);
  return /^[a-zA-Z0-9.-]{1,64}$/.test(id) && id !== "." && id !== "..";
}
export function validPageFormBlock(b: PageFormBlock) {
  if (!b || Object.keys(b).some((k) => !["response", "view", "collection", "columns", "preferred"].includes(k)))
    return false;
  if (
    b.columns !== undefined &&
    (!Array.isArray(b.columns) || b.columns.some((c) => typeof c !== "string" || !c.trim()))
  )
    return false;
  if (b.response !== undefined)
    return (
      b.collection === undefined &&
      b.preferred === undefined &&
      b.view === "answer" &&
      reference(b.response, "QuestionnaireResponse")
    );
  if (!reference(b.collection, "Basic")) return false;
  if (b.preferred !== undefined && (b.view !== "answer" || !reference(b.preferred, "QuestionnaireResponse")))
    return false;
  return ["answer", "list", "table", "history", "register", "inline", "definition", "unavailable"].includes(b.view);
}

export function pageFormAnchor(block: PageFormBlock, occurrence = 1) {
  const ref = (block.response || block.collection)!.replace("/", "-");
  return "form-" + ref + "-" + block.view + "-" + occurrence;
}

export function pageFormBlock(block: PageFormBlock) {
  if (!validPageFormBlock(block)) throw Error("Invalid page form reference.");
  return "```page-form\n" + JSON.stringify(block).replaceAll("`", "\\u0060") + "\n```";
}

export function parsePageFormBlock(raw: string): PageFormBlock | undefined {
  const match = /^```page-form[ \t]*\r?\n([^\r\n]+)\r?\n```$/.exec(raw.trim());
  if (!match) return;
  try {
    const b = JSON.parse(match[1]);
    if (validPageFormBlock(b)) return b;
  } catch {
    /* Leave malformed blocks editable as source. */
  }
}

type IO = { read(path: string): Promise<any>; all(path: string): Promise<any[]> };

export async function loadPageForm(b: PageFormBlock, io: IO) {
  if (!validPageFormBlock(b) || b.view === "unavailable") throw Error("Form unavailable.");
  const responses: QuestionnaireResponse[] = [];
  let target = b.collection;
  if (b.response) {
    const qr = await io.read(b.response);
    if (qr?.resourceType !== "QuestionnaireResponse" || b.response !== "QuestionnaireResponse/" + qr.id)
      throw Error("Response unavailable.");
    const id = responseCollection(qr);
    if (!id) throw Error("Missing response collection.");
    target = "Basic/" + id;
    responses.push(qr);
  }
  if (!target || !reference(target, "Basic")) throw Error("Invalid collection.");
  const collection = collectionOf(await io.read(target));
  if (!collection || "Basic/" + collection.id !== target) throw Error("Collection unavailable.");
  const statuses = isSharedDocument(collection) ? ["in-progress"] : ["completed", "amended"];
  if (!b.response && ["answer", "history", "table", "list"].includes(b.view)) {
    const params = new URLSearchParams({ collection: target, status: statuses.join(","), _count: "100" });
    responses.push(...(await io.all("QuestionnaireResponse?" + params)));
  }
  const ids = new Set<string>();
  for (const r of responses) {
    if (
      r.resourceType !== "QuestionnaireResponse" ||
      !r.id ||
      ids.has(r.id) ||
      !r.questionnaire ||
      responseCollection(r) !== collection.id ||
      !statuses.includes(r.status)
    )
      throw Error("Responses do not match this collection.");
    ids.add(r.id);
  }
  const canonical = b.response ? responses[0].questionnaire! : collection.questionnaire;
  const versions = new Map<string, Questionnaire>();
  await Promise.all(
    [...new Set([canonical, ...responses.map((r) => r.questionnaire!)])].map(async (versioned) => {
      if (!/^[a-z][a-z\d+.-]*:[^\s,|\\$]+\|[^\s,|\\$]+$/i.test(versioned)) throw Error("Invalid form version.");
      const [url, version] = versioned.split("|");
      const forms = await io.all("Questionnaire?" + new URLSearchParams({ url, version }));
      const matches = forms.filter((q) => q?.resourceType === "Questionnaire" && q.id && canonicalOf(q) === versioned);
      if (matches.length !== 1) throw Error("Form version missing or ambiguous.");
      versions.set(versioned, matches[0]);
    }),
  );
  return { collection, q: versions.get(canonical)!, versions, responses };
}

// Never promote an arbitrary search result to the current answer when the
// reviewed preference is missing, including when there is one remaining row.
export function selectedAnswer(block: PageFormBlock, responses: QuestionnaireResponse[]) {
  const selected = block.response ?? block.preferred;
  return selected
    ? responses.find((r) => "QuestionnaireResponse/" + r.id === selected)
    : responses.length === 1
      ? responses[0]
      : undefined;
}
