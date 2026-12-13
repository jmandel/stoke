import type {Attendee} from "../../src/wiki/attendance";
import { attendanceBlocks,attendanceText,nextAttendance } from "../../src/wiki/attendance";
import { embedsOf } from "../../src/blocks/model";
import type { Row, Tree } from "../tree";
import { meetingDate, type Meeting, meetingId, seriesKey, minutesText } from "../../src/wiki/minutes";
import { compositionToPage, markdownToSections, sectionsToMarkdown, type Page, type Section } from "../../src/wiki/model";
import { all } from "../api";

/** Reuse only live queries. Prior votes, discussion and attendance stay on their original page. */
export function priorQueries(page:Pick<Page,"sections">) {
  return [...new Set(embedsOf(sectionsToMarkdown(page.sections))
    .filter(e=>e.kind==="issues").map(e=>e.body.trim()).filter(Boolean))];
}

/** Adding an agenda to a group template must preserve its boilerplate and leave
 * other sections intact. Only append to explicitly named slots. */
export function seedMinutes(
  meeting: Meeting,
  agenda: string,
  previous?: Page,
  template?: Page,
  includeOpenActions: boolean | "previous" = !template,
  expected?:Attendee[],
): Section[] {
  const defaults = markdownToSections(minutesText(meeting, agenda, previous));
  const open = "Open actions in this space";
  const templateLists=template ? embedsOf(sectionsToMarkdown(template.sections)) : [];
  const fromPrevious=includeOpenActions==="previous" && previous;
  if (fromPrevious) {
    const slot=defaults.find(s=>s.title===open)!;
    slot.title="Open actions from previous minutes";
    slot.markdown=["```actions","pageid = "+JSON.stringify(previous.id),"done = false","show item, owner, due, page","```"].join("\n");
  } else if (!includeOpenActions || templateLists.some(x=>x.kind==="actions")) {
    const i = defaults.findIndex((s) => s.title === open);
    if (i !== -1) defaults.splice(i, 1);
  }
  const sections = template ? structuredClone(template.sections) : defaults;
  const prior = (previous?.sections??[]).flatMap(s=>attendanceBlocks(s.markdown));
  for(const section of sections){
    for(const block of attendanceBlocks(section.markdown).reverse()){
      const roster = !template && prior.length===1 ? prior[0].attendance : block.attendance;
      const next=nextAttendance(roster);
      if(expected) next.people=expected;
      section.markdown=section.markdown.slice(0,block.from)+attendanceText(next)+section.markdown.slice(block.to);
    }
  }
  if (!template) return sections;
  for (const slot of defaults) {
    if (!slot.title || !slot.markdown.trim() || !["Agenda", "Previous minutes", open, "Open actions from previous minutes"].includes(slot.title)) continue;
    if (slot.title==="Agenda" && templateLists.length) {
      for (const e of embedsOf(slot.markdown).reverse()) {
        if (e.kind==="issues" && templateLists.some(t=>t.kind==="issues" && t.body.trim()===e.body.trim()))
          slot.markdown=slot.markdown.slice(0,e.from)+slot.markdown.slice(e.to);
      }
      slot.markdown=slot.markdown.trim();
      if (!slot.markdown) continue;
    }
    const existing = sections.find((x) => {
      const name = x.title?.toLowerCase().replace(/:\s*$/, "").trim();
      return name === slot.title!.toLowerCase() || (slot.title === "Previous minutes" && name === "minutes approval");
    });
    if (!existing) sections.push(slot);
    else existing.markdown = [existing.markdown, slot.markdown].filter(Boolean).join("\n\n");
  }
  return sections;
}

export async function existingMeeting(space: string, meeting: Meeting) {
  const id = meetingId(space, meeting);
  const [raw] = await all("Composition?_id=" + id);
  if (!raw) return;
  const page = compositionToPage(raw);
  if (
    page.space !== space ||
    page.meeting?.day !== meeting.day ||
    seriesKey(page.meeting.series) !== seriesKey(meeting.series)
  ) {
    throw Error("Another page occupies this meeting id. Check the series and date.");
  }
  return page;
}

export interface SessionRow {
  id: string;
  title: string;
  parent?: string;
  day: string;
  series: string;
  zone?: string;
  template?: string;
  cancelled?: boolean;
  compact?: boolean;
}

/** Importers did not set Composition.event on historical minutes. Only suggest
 * a recurrence for dated titles which match a unique local minutes template.
 * This is a reading aid. It never writes inferred events to imported pages. */
export function meetingIndex(rows: Row[], templates: Row[]) {
  const byName = new Map<string, Row[]>();
  for (const t of templates) {
    if (!/\bminutes\b/i.test(t.title)) continue;
    const key = seriesKey(t.title);
    byName.set(key, [...(byName.get(key) || []), t]);
  }
  const match = (name: string) => {
    const ts = byName.get(seriesKey(name));
    if (ts?.length === 1) return ts[0];
  };
  const byId = new Map<string, SessionRow>();
  const bySeries = new Map<string, SessionRow[]>();
  for (const row of rows) {
    const { id, title, parent } = row;
    let entry: SessionRow;
    if (row.meeting && meetingDate(row.meeting.day) !== row.meeting.day) continue;
    if (row.meeting) entry = { id, title, parent, ...row.meeting, template: match(row.meeting.series)?.id };
    else {
      const parts = /^(.+?\bminutes)\s+(?:CC\s+)?(20\d{2}(?:-?\d{2}){2})(?:\s*[-–—]\s*(cancelled|canceled))?$/i.exec(
        title.trim(),
      );
      if (!parts) continue;
      const t = match(parts[1]),
        day = meetingDate(parts[2]);
      if (!t || !day) continue;
      entry = {
        id,
        title,
        parent,
        series: t.title,
        day,
        template: t.id,
        cancelled: !!parts[3],
        compact: !parts[2].includes("-"),
      };
    }
    byId.set(id, entry);
    const key = seriesKey(entry.series);
    if (!bySeries.has(key)) bySeries.set(key, []);
    bySeries.get(key)!.push(entry);
  }
  for (const items of bySeries.values()) items.sort((a, b) => b.day.localeCompare(a.day));
  return { byId, bySeries };
}

const cache = new WeakMap<Tree, ReturnType<typeof meetingIndex>>();
export function meetingsIn(tree?: Tree) {
  if (!tree) return undefined;
  let current = cache.get(tree);
  if (!current) {
    current = meetingIndex(tree.latest, tree.templates);
    cache.set(tree, current);
  }
  return current;
}

/** A shortcut from this page, an index containing one series, or its template. */
export function recurrence(tree: Tree | undefined, page: Page) {
  const index = meetingsIn(tree);
  if (!index) return;
  const self = index.byId.get(page.id);
  if (self) return self;
  if (page.type === "wiki-template") return index.bySeries.get(seriesKey(page.title))?.find((r) => r.template === page.id);
  const entries = tree?.children.get(page.id)?.flatMap((r) => index.byId.get(r.id) || []) || [];
  if (entries.length < 2 || new Set(entries.map((r) => seriesKey(r.series))).size !== 1) return;
  return entries.sort((a, b) => b.day.localeCompare(a.day))[0];
}

/** Continue a dated title convention when a local template makes it clear. */
export function seriesTitle(series: string, day: string, rows?: SessionRow[]) {
  const example = rows?.find((r) => r.compact !== undefined);
  if (!example) return day + " · " + series.trim();
  const suffix = /\s+CC\s+\d/i.test(example.title) ? " CC " : " ";
  return series.trim() + suffix + (example.compact ? day.replaceAll("-", "") : day);
}
