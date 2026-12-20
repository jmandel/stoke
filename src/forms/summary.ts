// Pure helpers for the responses page: table columns across form versions, rows, CSV and
// per-question summaries. No React, no fetch, so they are easy to test and reuse
// (e.g. a connectathon roster is a table over participation responses).
import {
  answerText, answersByLinkId, optionAnswer, optionLabel, questions, sameAnswer, valueOf, versionNumber,
  type Answer, type QItem, type Questionnaire, type QuestionnaireResponse,
} from "./model";
import { toCsvRows } from "../csv";

export interface Column { linkId: string; label: string; sections: string[]; item: QItem; onlyInVersions?: string[] }

/** One column per question, in the order of the newest version; questions only older versions had come last. */
export function columnsFor(versions: Questionnaire[]): Column[] {
  const sorted = [...versions].sort((a, b) => versionNumber(b) - versionNumber(a));
  const out: Column[] = [];
  const seen = new Map<string, Column>();
  const has = new Map<string, Set<string>>();
  for (const q of sorted) {
    for (const { item, sections } of questions(q)) {
      (has.get(item.linkId) ?? has.set(item.linkId, new Set()).get(item.linkId)!).add(q.version ?? "1");
      if (seen.has(item.linkId)) continue;
      const c: Column = { linkId: item.linkId, label: item.text ?? item.linkId, sections, item };
      seen.set(item.linkId, c); out.push(c);
    }
  }
  if (sorted.length > 1) for (const c of out) { const vs = has.get(c.linkId)!; if (vs.size < sorted.length) c.onlyInVersions = [...vs].sort((a, b) => +a - +b); }
  return out;
}
export const columnTitle = (c: Column) => [...c.sections, c.label].join(" › ");

export interface Row { qr: QuestionnaireResponse; version?: string; cells: Map<string, Answer[]> }
export const rowsFor = (qrs: QuestionnaireResponse[]): Row[] =>
  qrs.map((qr) => ({ qr, version: qr.questionnaire?.split("|")[1], cells: answersByLinkId(qr) }));

export const cellText = (as?: Answer[]) => (as || []).map(answerText).filter(Boolean).join("; ");

/** CSV with a header row: response id, status, author, authored, form version, then one column per question. */
export function toCsv(columns: Column[], rows: Row[], authorName: (qr: QuestionnaireResponse) => string = (qr) => qr.author?.display ?? qr.author?.reference ?? "Anonymous"): string {
  const head = ["Response", "Status", "Author", "Authored", "Form version", ...columns.map(columnTitle)];
  const body = rows.map((r) => [r.qr.id ?? "", r.qr.status, authorName(r.qr), r.qr.authored ?? "", r.version ?? "", ...columns.map((c) => cellText(r.cells.get(c.linkId)))]);
  return toCsvRows([head, ...body]) + "\r\n";
}

export type Summary =
  | { kind: "counts"; answered: number; bars: { label: string; count: number; other?: boolean }[]; multi: boolean }
  | { kind: "numbers"; answered: number; min: number; max: number; mean: number; median: number; bins: { from: number; to: number; count: number; label: string }[] }
  | { kind: "dates"; answered: number; first: string; last: string }
  | { kind: "texts"; answered: number; texts: { text: string; qr: QuestionnaireResponse }[] };

/** A summary of one question's answers across responses (empty answers left out). */
export function summarize(item: QItem, rows: Row[]): Summary {
  const per = rows.map((r) => ({ qr: r.qr, as: r.cells.get(item.linkId) || [] })).filter((x) => x.as.length);
  const answered = per.length;
  const all = per.flatMap((x) => x.as);
  if (item.type === "choice" || item.type === "open-choice" || item.type === "boolean") {
    const bars: { label: string; count: number; other?: boolean; a?: Answer }[] = item.type === "boolean"
      ? [{ label: "Yes", count: 0, a: { valueBoolean: true } }, { label: "No", count: 0, a: { valueBoolean: false } }]
      : (item.answerOption || []).map((o) => ({ label: optionLabel(o), count: 0, a: optionAnswer(o) }));
    for (const a of all) {
      const hit = bars.find((b) => b.a && sameAnswer(b.a, a));
      if (hit) hit.count++;
      else { const t = answerText(a); const o = bars.find((b) => b.other && b.label === t); if (o) o.count++; else bars.push({ label: t, count: 1, other: true }); }
    }
    return { kind: "counts", answered, multi: Boolean(item.repeats), bars: bars.map(({ a: _a, ...b }) => b) };
  }
  if (item.type === "integer" || item.type === "decimal") {
    const ns = all.map((a) => Number(valueOf(a))).filter(Number.isFinite).sort((a, b) => a - b);
    if (!ns.length) return { kind: "numbers", answered: 0, min: 0, max: 0, mean: 0, median: 0, bins: [] };
    const min = ns[0], max = ns[ns.length - 1];
    const mean = ns.reduce((s, n) => s + n, 0) / ns.length;
    const median = ns.length % 2 ? ns[(ns.length - 1) / 2] : (ns[ns.length / 2 - 1] + ns[ns.length / 2]) / 2;
    return { kind: "numbers", answered, min, max, mean, median, bins: histogram(ns, item.type === "integer") };
  }
  if (item.type === "date" || item.type === "dateTime") {
    const ds = all.map((a) => String(valueOf(a))).sort();
    return { kind: "dates", answered, first: ds[0] ?? "", last: ds[ds.length - 1] ?? "" };
  }
  return { kind: "texts", answered, texts: per.flatMap((x) => x.as.map((a) => ({ text: answerText(a), qr: x.qr }))).filter((t) => t.text) };
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ""));
/** Integers spanning up to 7 values get one bar per value; otherwise up to 6 equal-width bins (whole-number edges for integers). */
export function histogram(ns: number[], integer: boolean): { from: number; to: number; count: number; label: string }[] {
  const min = ns[0], max = ns[ns.length - 1];
  if (min === max) return [{ from: min, to: max, count: ns.length, label: fmt(min) }];
  if (integer && max - min + 1 <= 7) {
    return Array.from({ length: max - min + 1 }, (_, i) => ({ from: min + i, to: min + i, count: ns.filter((n) => n === min + i).length, label: String(min + i) }));
  }
  const k = Math.min(6, Math.max(2, Math.ceil(Math.sqrt(ns.length)) + 1));
  if (integer) {
    const w = Math.ceil((max - min + 1) / k);
    const bins = [];
    for (let from = min; from <= max; from += w) {
      const to = Math.min(max, from + w - 1);
      bins.push({ from, to, count: ns.filter((n) => n >= from && n <= to).length, label: from === to ? String(from) : `${from}–${to}` });
    }
    return bins;
  }
  const w = (max - min) / k;
  return Array.from({ length: k }, (_, i) => {
    const from = min + i * w, to = i === k - 1 ? max : min + (i + 1) * w;
    const count = ns.filter((n) => n >= from && (i === k - 1 ? n <= to : n < to)).length;
    return { from, to, count, label: i === k - 1 ? `${fmt(from)} to ${fmt(to)}` : `${fmt(from)} to under ${fmt(to)}` };
  });
}
