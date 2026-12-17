import { meetingDate } from "../src/wiki/minutes";
import type { Space } from "../src/model";
import { exactSpace, scopeCode } from "./search/scope";
import { pageRoute } from "../src/wiki/urls";
// A dated series can fill the entire recent window before its yearly index.
// For an explicit year and a topic, allow roughly a year of weekly titles.
// Keep document bodies and ordinary typeahead at the regular page size.
export function titleWindow(term: string, size: number) {
  return /(?:^|\s)20\d{2}(?:$|\s)/.test(term) && /\p{L}/u.test(term) ? Math.max(size, 80) : size;
}

// A token such as 2026 or 1 should match an entire year or edition more
// strongly than a fragment of 20261207, 2026-12-07 or 1.5.
function tokens(text: string) {
  return new Set(text.match(/\d+(?:[./-]\d+)+|[\p{L}\p{N}]+/gu));
}

// Recency is measured from source edits, never HAPI ingestion time.
export interface Match {
  title: string;
  to?: string;
  date?: string;
  when?: string;
  mine?: boolean;
  local?: boolean;
  direct?: boolean;
  contextMatch?: boolean;
}
export function rankMatches<T extends Match>(hits: T[], term: string, recent: string[], now = Date.now()) {
  term = term.toLowerCase().trim();
  const words = term.split(/\s+/);
  const numbers = words.filter((w) => /^\d+$/.test(w));
  const scored = hits.map((hit) => {
    const title = hit.title.toLowerCase();
    const visit = recent.indexOf(pageRoute(hit.to || ""));
    const days = Math.max(0, now - Date.parse(hit.date || hit.when || "")) / 86400000;
    const matches = words.every((w) => title.includes(w));
    const parts = matches && numbers.length ? tokens(title) : undefined;
    const score =
      (hit.direct ? 500 : 0) +
      (title === term ? 120 : title.includes(term) ? 85 : matches ? 65 : hit.contextMatch ? 45 : 0) +
      (parts && numbers.every((n) => parts.has(n)) ? 40 : 0) +
      (hit.mine ? 14 : 0) +
      (hit.local ? 8 : 0) +
      (visit < 0 ? 0 : Math.max(5, 22 - visit)) +
      (Number.isFinite(days) ? 40 / (1 + days / 60) : 0);
    return { hit, score };
  });
  const seen = new Set<string>();
  return scored
    .sort((a, b) => b.score - a.score)
    .flatMap(({ hit }) => {
      if (!hit.to || seen.has(pageRoute(hit.to))) return [];
      seen.add(pageRoute(hit.to));
      return [hit];
    });
}

// Imported minutes often use an English date in the title. Only infer a
// complete, valid day. Keep this separate from canonical meeting identity.
const months = "january february march april may june july august september october november december".split(" ");
const english = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})\b(?:,?\s+(20\d{2})\b)?/i;

function englishDay(match: RegExpExecArray) {
  const month = months.findIndex(m => m.startsWith(match[1].toLowerCase()));
  // Leap year for validating a month/day without assuming the user's year.
  return meetingDate([match[3] ?? "2000", String(month + 1).padStart(2, "0"), match[2].padStart(2, "0")].join("-"));
}

export function minutesDay(title: string) {
  const numeric = meetingDate(title);
  if (numeric) return numeric;
  const match = english.exec(title);
  if (match?.[3]) return englishDay(match);
}

// Expand the date inside a meeting title query, never the source edit date.
// Preserve every other title constraint and leave quoted searches untouched.
export function meetingTitleDate(query: string) {
  if (!/\b(?:minutes|meeting|agenda|wgm)\b/i.test(query) || query.includes('"')) return;
  const match = english.exec(query);
  if (!match || !/(^|\s)$/.test(query.slice(0, match.index)) ||
      !/^(\s|$)/.test(query.slice(match.index + match[0].length))) return;
  const date = englishDay(match);
  if (!date) return;
  const [, month, day] = date.split("-");
  const name = months[Number(month) - 1];
  const names = new Set([name, name.slice(0, 3), match[1].toLowerCase()]);
  const forms = [month + "-" + day, month + day];
  for (const m of names) {
    forms.push(m + " " + day);
    if (day.startsWith("0")) forms.push(m + " " + day[1]);
  }
  if (match[0].includes(".")) forms.push(match[0].split(/\s+/).slice(0,2).join(" ").replace(/,$/, ""));
  const rest = query.replace(match[0], " ").trim();
  return { forms, rest, day: match[3] ? date : date.slice(4), year: match[3] };
}

// Compact dates can match a fragment of another date. Promote complete
// matching days, newest elapsed meeting first when the year was omitted.
export function rankMeetingDay<T extends Dated & { title: string }>(
  hits: T[], query: NonNullable<ReturnType<typeof meetingTitleDate>>, today: string,
) {
  const words = query.rest.toLowerCase().split(/\s+/);
  const dated: { hit: T; meeting: string }[] = [];
  const other: T[] = [];
  for (const hit of hits) {
    const meeting = minutesDay(hit.title);
    const title = hit.title.toLowerCase();
    if (meeting && meeting.endsWith(query.day) && words.every(w => title.includes(w))) dated.push({ hit, meeting });
    else other.push(hit);
  }
  dated.sort((a,b) => orderMinutes(a,b,today));
  return [...dated.map(d => d.hit), ...other];
}

// A bare minutes query asks for the latest meeting. A pre-created agenda
// with a future meeting date should not displace today's notes.
type Dated = { meeting?: string; when?: string };
export function orderMinutes(a: Dated, b: Dated, today: string) {
  const x = (a.meeting || a.when || "").slice(0, 10);
  const y = (b.meeting || b.when || "").slice(0, 10);
  if (!x || !y) return Number(!x) - Number(!y);
  if ((x > today) !== (y > today)) return x > today ? 1 : -1;
  return x > today ? x.localeCompare(y) : y.localeCompare(x);
}

// Recognize a meeting series only when the entire remaining phrase names
// one known space. A plain code adds title spellings, never a scope filter.
export function minutesQuery(q: string, spaces: Space[], selected: Space[]) {
  const parts = /^(?:(.+?)\s+)?((?:meeting\s+)?minutes)(?:\s+(.+))?$/i.exec(q.trim());
  if (!parts || (parts[1] && parts[3])) return;
  const name = parts[1] || parts[3];
  const space = name ? exactSpace(name, spaces) : selected.length === 1 ? selected[0] : undefined;
  if (name && !space) return;
  const aliases = space ? [...new Set([space.key, scopeCode(space), space.name].filter(Boolean))] : [];
  const alias = name && !/\s/.test(name) ? name : undefined;
  const terms = parts[2].toLowerCase().split(/\s+/);
  return { aliases, alias, terms, named: !!name };
}

function phrase(text: string) {
  return " " + (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ") + " ";
}

// Compare series within the latest week for scoped searches. A subgroup
// meeting today still wins over last week's main meeting.
export function rankMinutes<T extends Dated & { title: string }>(
  hits: T[], query: NonNullable<ReturnType<typeof minutesQuery>>, today: string,
) {
  const aliases = query.aliases.map(phrase);
  const ranked = hits.map(hit => {
    const title = phrase(hit.title);
    const series = aliases.some(alias => title.includes(alias));
    const match = query.terms.every(word => title.includes(" " + word + " "));
    const day = (hit.meeting || hit.when || "").slice(0, 10);
    const futurePeriod = !hit.meeting && /\b(20\d{2})(?:0[1-9]|1[0-2])?\b/.exec(hit.title);
    const future = day > today || !!futurePeriod && futurePeriod[1] > today.slice(0,4);
    const week = day && !future ? Math.floor((Date.parse(day) / 86400000 + 3) / 7) : 0;
    return { hit, series, match, future, week };
  });
  ranked.sort((a, b) =>
    Number(b.match) - Number(a.match) ||
    (query.named ? Number(b.series) - Number(a.series) : 0) ||
    Number(a.future) - Number(b.future) ||
    (a.week && a.week === b.week ? Number(b.series) - Number(a.series) : 0) ||
    orderMinutes(a.hit, b.hit, today));
  return ranked.map(row => row.hit);
}
