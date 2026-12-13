import { NS } from "../model";
import { spaceOf, type Questionnaire } from "../forms/model";

export const quarterSource = NS + "/identifier/confluence-quarter-page";
export const patternQuery = "Questionnaire?identifier=" + encodeURIComponent(quarterSource + "|") + "&_count=100";
export const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const dayKeys = weekdays.map((day) => day.slice(0, 3).toLowerCase());
export interface QuarterPattern {
  page: string;
  first: number;
  days: number;
  zero: boolean;
  max: number;
  slots: string[];
  sources: number;
}

export function asPattern(page: string, slots: string[]): QuarterPattern | undefined {
  if (!slots.length || slots.length !== new Set(slots).size) return;
  const first = dayKeys.indexOf(slots[0].slice(0, 3));
  let days = 0,
    max = 0;
  for (const id of slots) {
    const index = dayKeys.indexOf(id.slice(0, 3));
    if (index < 0 || !/^\w{3}-q[0-5]$/.test(id)) return;
    const day = ((index - first + 7) % 7) + 1;
    if (day < days) return;
    days = day;
    max = Math.max(max, +id.at(-1)!);
  }
  return { page, first, days, zero: slots.some((s) => s.endsWith("-q0")), max, slots, sources: 1 };
}

export function choicesFrom(forms: Questionnaire[], space: string) {
  const unique = new Map<string, QuarterPattern>();
  for (const q of forms) {
    const page = q.identifier?.find((e: any) => e.system === quarterSource)?.value;
    if (!/^\d+$/.test(page) || q.id !== "cf-quarters-" + page || q.status !== "retired" || spaceOf(q) !== space)
      continue;
    const layout = asPattern(
      page,
      (q.item ?? []).map((i) => i.linkId),
    );
    if (!layout) continue;
    const key = layout.slots.join(",");
    const previous = unique.get(key);
    if (previous) {
      previous.sources++;
      if (+page > +previous.page) previous.page = page;
    } else unique.set(key, layout);
  }
  return Array.from(unique.values()).sort((a, b) => b.sources - a.sources || b.slots.length - a.slots.length);
}

// Use calendar positions within the displayed week. Correcting the meeting
// date keeps any changes the author already made to the selection.
export function unselectedFields(layout: QuarterPattern) {
  const skipped = new Set<string>();
  for (let d = 0; d < layout.days; d++)
    for (let q = layout.zero ? 0 : 1; q <= layout.max; q++) {
      if (!layout.slots.includes(dayKeys[(layout.first + d) % 7] + "-q" + q)) skipped.add(d + "-q" + q);
    }
  return skipped;
}
