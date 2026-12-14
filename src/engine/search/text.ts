import { Parser } from "htmlparser2";
import { indexTerms } from "../metadata";

// Only index the narrative's rendered text. Avoid identifiers in attributes
// and avoid treating punctuation in link targets as words in the narrative.
function narrative(div: string) {
  const words: string[] = [];
  const parser = new Parser(
    {
      ontext(t) {
        words.push(t);
      },
    },
    { decodeEntities: true }
  );
  parser.end(div);
  return words.join(" ");
}
export function indexedValues(resource: any) {
  const rows = indexTerms(resource);
  const text = resource.text?.div && narrative(resource.text.div);
  if (text) rows.push({ code: "_text", type: "string", value: text });
  // Stoke uses content search for Communication payloads. Keep payloads
  // separate so phrases cannot cross attachments, comments or replies.
  if (resource.resourceType === "Communication") {
    for (const payload of resource.payload ?? []) {
      if (payload.contentString)
        rows.push({
          code: "_content",
          type: "string",
          value: payload.contentString,
        });
    }
  }
  return rows;
}
