import { canonicalOf, EXT_FORM, withSpace, type QItem, type Questionnaire } from "../forms/model";
import { NS } from "../model";
import { sessionEvent, type SessionDirectory } from "./schedule";

const types = [
  ["1", "Build/Test/Validate"],
  ["2", "Code Review"],
  ["3", "Demo"],
  ["4", "Education"],
  ["5", "IG Review"],
  ["6", "Office Hours"],
  ["7", "Discussion"],
  ["8", "Reference Implementation"],
  ["9", "Touchpoint"],
  ["10", "Track Highlight"],
  ["11", "Track Kick Off"],
];

// A successor keeps the original field definitions and answer codes.
// Track options always come from the event's current Composition references.
export function sessionTemplate(
  directory: SessionDirectory,
  space: string,
  owner: string,
  title: string,
  source?: Questionnaire,
): Questionnaire {
  if (!directory.zone) throw Error("A session schedule needs an event time zone.");
  const zone = directory.zone.replaceAll("_", " ");
  const id = "session-" + directory.event;
  function field(initial: QItem): QItem {
    if (!source) return initial;
    const existing = source.item?.find((item) => item.linkId === initial.linkId);
    if (!existing) throw Error("Missing session field " + initial.linkId);
    return structuredClone(existing);
  }
  const help = (key: string, text: string): QItem[] => [{ type: "display", linkId: key + "-help", text }];
  return withSpace(
    {
      resourceType: "Questionnaire",
      id,
      url: NS + "/Questionnaire/" + id,
      version: source ? "2" : "1",
      status: "active",
      title,
      ...(source ? { derivedFrom: [canonicalOf(source)] } : {}),
      extension: [
        { url: sessionEvent, valueReference: { reference: "Composition/" + directory.event } },
        { url: EXT_FORM.owner, valueReference: { reference: owner } },
      ],
      item: [
        { ...field({ linkId: "sessiontitle", type: "string", required: true }), text: "Session title" },
        field({ linkId: "speakers", text: "Speakers", type: "string", required: true }),
        {
          ...field({
            linkId: "description",
            text: "Description",
            type: "text",
            item: help("description", "Up to 1,000 characters."),
          }),
          maxLength: 1000,
        },
        {
          linkId: "tracks",
          type: "reference",
          text: "Tracks",
          repeats: true,
          required: true,
          item: help("tracks", "Choose one or more tracks. The same session appears on each track page."),
        },
        {
          ...field({
            linkId: "tracktype",
            type: "open-choice",
            repeats: true,
            answerOption: types.map(([code, display]) => ({ valueCoding: { code, display } })),
          }),
          text: "Session type",
        },
        {
          ...field({ linkId: "date", text: "Date", type: "date" }),
          item: help("date", "Leave the date and times blank if the session has not been scheduled."),
        },
        { ...field({ linkId: "timestart", type: "time" }), text: "Start time", item: help("timestart", zone) },
        { ...field({ linkId: "timeend", type: "time" }), text: "End time", item: help("timeend", zone) },
      ],
    },
    space,
  );
}
