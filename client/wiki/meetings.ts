import { type Meeting, meetingId, seriesKey, minutesText } from "../../src/wiki/minutes";
import { compositionToPage, markdownToSections, type Page, type Section } from "../../src/wiki/model";
import { all } from "../api";

/** Adding an agenda to a group template must preserve its boilerplate and leave
 * other sections intact. Only append to explicitly named slots. */
export function seedMinutes(meeting: Meeting, agenda: string, previous?: Page, template?: Page): Section[] {
  const defaults = markdownToSections(minutesText(meeting, agenda, previous));
  if (!template) return defaults;
  const sections = structuredClone(template.sections);
  for (const slot of defaults) {
    if (!slot.title || !slot.markdown.trim() || !["Agenda", "Previous minutes"].includes(slot.title)) continue;
    const existing = sections.find((x) => x.title?.toLowerCase() === slot.title!.toLowerCase());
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
