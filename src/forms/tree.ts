// Pure edits on a Questionnaire's item tree, addressed by linkId (unique within a form).
import { allLinkIds, isQuestion, slug, valueKeyOf, walkItems, type EnableWhen, type QItem, type Questionnaire } from "./model";

export function mapItems(items: QItem[] | undefined, fn: (i: QItem) => QItem | null): QItem[] | undefined {
  if (!items) return items;
  const out: QItem[] = [];
  for (const i of items) {
    const j = fn(i);
    if (!j) continue;
    out.push(j.item ? { ...j, item: mapItems(j.item, fn) } : j);
  }
  return out;
}
export const updateItem = (q: Questionnaire, linkId: string, fn: (i: QItem) => QItem): Questionnaire =>
  ({ ...q, item: mapItems(q.item, (i) => (i.linkId === linkId ? fn(i) : i)) });

/** Find the list holding an item, and its index. `null` parent means the top level. */
function locate(items: QItem[], linkId: string, parent: QItem | null = null): { list: QItem[]; index: number; parent: QItem | null } | undefined {
  const index = items.findIndex((i) => i.linkId === linkId);
  if (index >= 0) return { list: items, index, parent };
  for (const i of items) { const r = locate(i.item || [], linkId, i); if (r) return r; }
  return undefined;
}
const cloneQ = (q: Questionnaire): Questionnaire => structuredClone(q);

export function siblingsOf(q: Questionnaire, linkId: string) { return locate(q.item || [], linkId); }

/** Move an item up (-1) or down (+1) among its siblings. */
export function moveItem(q: Questionnaire, linkId: string, delta: number): Questionnaire {
  const c = cloneQ(q);
  const at = locate(c.item || [], linkId);
  if (!at) return q;
  const to = at.index + delta;
  if (to < 0 || to >= at.list.length) return q;
  const [it] = at.list.splice(at.index, 1);
  at.list.splice(to, 0, it);
  return c;
}
/** Move an item so it sits just before `beforeId` (same or another list), or at the end of `intoGroup`'s items. */
export function moveTo(q: Questionnaire, linkId: string, target: { beforeId?: string; intoGroup?: string | null }): Questionnaire {
  if (target.beforeId === linkId) return q;
  const c = cloneQ(q);
  const at = locate(c.item || [], linkId);
  if (!at) return q;
  // Can't move a section into itself.
  let inside = false;
  walkItems([at.list[at.index]], (i) => { if (i.linkId === target.beforeId || i.linkId === target.intoGroup) inside = true; });
  if (inside) return q;
  const [it] = at.list.splice(at.index, 1);
  if (target.beforeId) {
    const dest = locate(c.item || [], target.beforeId)!;
    dest.list.splice(dest.index, 0, it);
  } else if (target.intoGroup) {
    const g = locate(c.item || [], target.intoGroup)!;
    const grp = g.list[g.index];
    grp.item = [...(grp.item || []), it];
  } else {
    c.item = [...(c.item || []), it];
  }
  return c;
}
/** Into the section just above it (as its last item). */
export function indentItem(q: Questionnaire, linkId: string): Questionnaire {
  const at = locate(q.item || [], linkId);
  const prev = at && at.index > 0 ? at.list[at.index - 1] : undefined;
  return prev?.type === "group" ? moveTo(q, linkId, { intoGroup: prev.linkId }) : q;
}
/** Out of its section, to just after it. */
export function outdentItem(q: Questionnaire, linkId: string): Questionnaire {
  const at = locate(q.item || [], linkId);
  if (!at?.parent) return q;
  const c = cloneQ(q);
  const here = locate(c.item || [], linkId)!;
  const [it] = here.list.splice(here.index, 1);
  const p = locate(c.item || [], at.parent.linkId)!;
  p.list.splice(p.index + 1, 0, it);
  return c;
}
export function canIndent(q: Questionnaire, linkId: string) {
  const at = locate(q.item || [], linkId);
  return Boolean(at && at.index > 0 && at.list[at.index - 1].type === "group");
}

/** Remove an item; conditions that pointed at it (or its children) are dropped too. Returns how many. */
export function removeItem(q: Questionnaire, linkId: string): { q: Questionnaire; droppedConditions: number } {
  const gone = new Set<string>();
  const at = locate(q.item || [], linkId);
  if (at) walkItems([at.list[at.index]], (i) => gone.add(i.linkId));
  let dropped = 0;
  const item = mapItems(q.item, (i) => {
    if (i.linkId === linkId) return null;
    if (!i.enableWhen?.some((e) => gone.has(e.question))) return i;
    const enableWhen = i.enableWhen.filter((e) => !gone.has(e.question));
    dropped += i.enableWhen.length - enableWhen.length;
    return { ...i, enableWhen: enableWhen.length ? enableWhen : undefined, enableBehavior: enableWhen.length > 1 ? i.enableBehavior : undefined };
  });
  return { q: { ...q, item }, droppedConditions: dropped };
}

/** A linkId not used yet in the form, from a base such as a slug of the question text. */
export function uniqueLinkId(q: Questionnaire, base: string, also: Set<string> = new Set()) {
  const used = allLinkIds(q);
  const b = slug(base, 32) || "item";
  if (!used.has(b) && !also.has(b)) return b;
  for (let n = 2; ; n++) if (!used.has(`${b}-${n}`) && !also.has(`${b}-${n}`)) return `${b}-${n}`;
}

/** Rename a linkId everywhere it is used in the form: the item, help ids, enableWhen and templates. */
export function renameLinkId(q: Questionnaire, from: string, to: string): Questionnaire {
  if (from === to) return q;
  const item = mapItems(q.item, (i) => ({
    ...i,
    linkId: i.linkId === from ? to : i.linkId === `${from}-help` ? `${to}-help` : i.linkId,
    ...(i.enableWhen ? { enableWhen: i.enableWhen.map((e) => (e.question === from ? { ...e, question: to } : e)) } : {}),
  }));
  const s = JSON.stringify(q.extension ?? null)
    .replaceAll(`"valueString":${JSON.stringify(from)}`, `"valueString":${JSON.stringify(to)}`)
    .replaceAll(`{${from}}`, `{${to}}`);
  return { ...q, item, extension: JSON.parse(s) ?? undefined };
}

/** Deep copy of an item with fresh linkIds; conditions inside the copy follow the copy. */
export function duplicateItem(q: Questionnaire, linkId: string): { q: Questionnaire; newId?: string } {
  const at = locate(q.item || [], linkId);
  if (!at) return { q };
  const orig = at.list[at.index];
  const ids = new Map<string, string>();
  const taken = new Set<string>();
  walkItems([orig], (i) => { const n = uniqueLinkId(q, `${i.linkId}-copy`, taken); taken.add(n); ids.set(i.linkId, n); });
  const copy = mapItems([structuredClone(orig)], (i) => ({
    ...i, linkId: ids.get(i.linkId) ?? i.linkId,
    ...(i.enableWhen ? { enableWhen: i.enableWhen.map((e) => ({ ...e, question: ids.get(e.question) ?? e.question })) } : {}),
  }))![0];
  copy.text = copy.text ? `${copy.text} (copy)` : copy.text;
  const c = cloneQ(q);
  const here = locate(c.item || [], linkId)!;
  here.list.splice(here.index + 1, 0, copy);
  return { q: c, newId: copy.linkId };
}

export function insertItem(q: Questionnaire, item: QItem, where: { after?: string; intoGroup?: string } = {}): Questionnaire {
  const c = cloneQ(q);
  if (where.after) {
    const at = locate(c.item || [], where.after);
    if (at) { at.list.splice(at.index + 1, 0, item); return c; }
  }
  if (where.intoGroup) {
    const at = locate(c.item || [], where.intoGroup);
    if (at) { const g = at.list[at.index]; g.item = [...(g.item || []), item]; return c; }
  }
  c.item = [...(c.item || []), item];
  return c;
}

/** The answer[x] key an enableWhen on this question should use. */
export function answerKeyFor(i: QItem): string | undefined {
  switch (i.type) {
    case "boolean": return "answerBoolean";
    case "integer": return "answerInteger";
    case "decimal": return "answerDecimal";
    case "date": return "answerDate";
    case "time": return "answerTime";
    case "dateTime": return "answerDateTime";
    case "string": case "text": case "url": return "answerString";
    case "choice": case "open-choice": {
      const k = i.answerOption?.[0] ? valueKeyOf(i.answerOption[0]) : "valueCoding";
      return k?.replace("value", "answer");
    }
    default: return undefined;
  }
}

/** Problems that block saving or publishing. */
export function checkForm(q: Questionnaire): string[] {
  const out: string[] = [];
  if (!q.title?.trim()) out.push("The form needs a title");
  const seen = new Set<string>();
  const byId = new Map<string, QItem>();
  walkItems(q.item, (i) => byId.set(i.linkId, i));
  walkItems(q.item, (i, parents) => {
    const name = `“${i.text || i.linkId}”`;
    if (seen.has(i.linkId)) out.push(`Two items have the ID ${i.linkId}`);
    seen.add(i.linkId);
    if (!/^[A-Za-z0-9._\-]{1,64}$/.test(i.linkId)) out.push(`${name} has an ID with spaces or symbols (${i.linkId})`);
    const isHelp = i.type === "display" && parents.length > 0 && isQuestion(parents[parents.length - 1]);
    if (!isHelp && !i.text?.trim() && i.type !== "group") out.push(`An item (${i.linkId}) has no text`);
    if ((i.type === "choice" || i.type === "open-choice") && !i.answerOption?.length && !i.answerValueSet) out.push(`${name} has no answer options`);
    if (i.type === "group" && !i.item?.length) out.push(`Section ${name} is empty`);
    for (const e of i.enableWhen || []) {
      const t = byId.get(e.question);
      if (!t) { out.push(`${name} depends on a question that is not in the form (${e.question})`); continue; }
      if (e.question === i.linkId) out.push(`${name} depends on itself`);
      const k = Object.keys(e).find((x) => x.startsWith("answer"));
      if (!k) out.push(`${name}: a condition has no answer`);
      else if (e.operator !== "exists" && k !== answerKeyFor(t)) out.push(`${name}: a condition no longer matches the type of “${t.text || t.linkId}”`);
    }
  });
  return out;
}

export function conditionText(e: EnableWhen, target?: QItem) {
  const k = Object.keys(e).find((x) => x.startsWith("answer"));
  const v: any = k ? (e as any)[k] : undefined;
  const val = k === "answerCoding" ? v?.display ?? v?.code : k === "answerBoolean" ? (v ? "Yes" : "No") : String(v ?? "");
  const q = `“${target?.text ?? e.question}”`;
  if (e.operator === "exists") return `${q} ${v ? "is answered" : "is not answered"}`;
  const op = { "=": "is", "!=": "is not", ">": ">", "<": "<", ">=": "≥", "<=": "≤" }[e.operator];
  return `${q} ${op} ${val}`;
}
