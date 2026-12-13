import { NS } from "../model";
import { pollItems } from "./confluence";

// The page owns the prose and links. A group answers one independent question.
// Use the source macro ID, since multiple items may have the same title.
export function archivedPoll(p: {
  id: string;
  title: string;
  version?: { number: number };
  body?: { storage?: { value?: string } };
}) {
  const rows = pollItems(p.body?.storage?.value ?? "");
  if (!rows.length) return;
  const id = "cf-poll-" + p.id;
  const seen = new Set<string>();
  const item = rows.map((row, index) => {
    let linkId = row.id && /^[\w.-]{1,128}$/.test(row.id) ? row.id : "item-" + (index + 1);
    while (seen.has(linkId)) linkId += "-" + (index + 1);
    seen.add(linkId);
    const extension = Object.entries(row.flags).map(([key, valueBoolean]) => ({
      url: NS + "/StructureDefinition/poll-" + key,
      valueBoolean,
    }));
    const options = row.options.map((display, i) => ({
      valueCoding: { system: NS + "/CodeSystem/" + id + "/" + linkId, code: String(i + 1), display },
    }));
    return {
      linkId,
      type: "group",
      text: row.title || "Item " + (index + 1),
      ...(extension.length ? { extension } : {}),
      item: [
        options.length
          ? { linkId: linkId + ".choice", type: "choice", text: "Vote", answerOption: options }
          : { linkId: linkId + ".missing", type: "display", text: "Choice list unavailable in the export." },
        ...(row.flags.showComments ? [{ linkId: linkId + ".comment", type: "text", text: "Comment" }] : []),
      ],
    };
  });
  return {
    resourceType: "Questionnaire",
    id,
    url: NS + "/Questionnaire/" + id,
    version: String(p.version?.number ?? 1),
    identifier: [{ system: NS + "/identifier/confluence-poll-page", value: p.id }],
    title: p.title,
    status: "retired",
    description:
      "Imported poll definition. See Composition/cf-" +
      p.id +
      " for the wording and instructions. This archive does not accept votes.",
    subjectType: ["Composition"],
    item,
  };
}
