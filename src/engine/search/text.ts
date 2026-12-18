import {sourceDocument} from "../../wiki/structured";
import {fencedBlocks} from "../../wiki/fences";
import {parsePageFormBlock} from "../../wiki/pageForm";
import {EXT_PAGE} from "../../wiki/model";
import { visitPrimitives } from "../wire";
import { NS } from "../../model";
import { Parser } from "htmlparser2";
import { containedEnabled, indexContainedChild, indexTermsWithPresence } from "../metadata";
import { outlineRow } from "../../wiki/outlineServer";

// Reverse links cover both structured document sources and fenced blocks.
// Keep the postings on the page, so moving or removing a block, permission
// changes and search rebuilds cannot leave a stale list on the collection.
export function formPlacements(resource:any) {
  const refs=new Set<string>();
  const source=sourceDocument(resource);
  if (source) refs.add(source);
  function visit(sections:any[]) {
    for(const section of sections) {
      const md=section.extension?.find((e:any)=>e.url===EXT_PAGE.markdown)?.valueMarkdown;
      if(typeof md==="string")for(const {value:b} of fencedBlocks(md,"page-form",parsePageFormBlock)) {
        if(b.view==="unavailable") continue;
        for(const ref of [b.response,b.collection,b.preferred])if(ref)refs.add(ref);
      }
      if(section.section)visit(section.section);
    }
  }
  visit(resource.section??[]);
  return refs;
}

// An internal posting, never a user-selectable search parameter. Appending
// it last allows older indexes to upgrade without renumbering any term.
export function outlineTerm(resource: any) {
  const subject = resource.subject?.reference;
  if (typeof subject !== "string") return;
  const space = /^Group\/([A-Za-z0-9.-]{1,64})(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/.exec(subject)?.[1];
  if (!space) return;
  const row = outlineRow(resource);
  if (row) return { code: "@outline", type: "string", system: space, value: JSON.stringify(row) };
}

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

// One term per resource. JSON keeps the original value boundaries available
// for phrase and literal rechecks. A reference is a value, never a traversal.
export function contentTerm(resource: any) {
  const fields = new Set<string>();
  visitPrimitives(resource, (type, value) => {
    if (type !== "base64Binary") fields.add(type === "xhtml" ? narrative(value) : value);
  }, (type, obj) => type === "Extension" && obj.url === NS + "/StructureDefinition/calendar-private");
  return { code: "@whole", type: "string", value: JSON.stringify([...fields]) };
}

export function indexedValues(resource: any) {
  const { terms, extras, presence, systemTokens } = indexTermsWithPresence(resource);
  // _id resolves directly from resource.key and _lastUpdated resolves directly
  // from revision.recorded + revision.body->'meta'->>'lastUpdated', saving ~20%
  // of indexed_term rows without losing any FHIR search or sort semantics.
  const rows = terms.filter((t) => t.code !== "_id" && t.code !== "_lastUpdated");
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
  if (resource.resourceType === "Composition") {
    const term = outlineTerm(resource);
    if (term) rows.push(term);
    for (const value of formPlacements(resource))
      rows.push({code:"@form-placement",type:"string",value});
  }
  if (presence.length) rows.push(...presence);
  // Generation 8 and earlier have exactly this prefix. Preserve ordinals.
  for (const t of systemTokens) {
    if (t.value.startsWith("@ref-id:")) extras.push(t);
    else rows.push(t);
  }
  for (const t of extras) rows.push(t);
  if (resource.resourceType === "Communication") rows.push(contentTerm(resource));
  if ((resource.resourceType === "ValueSet" || resource.resourceType === "CodeSystem") &&
      typeof resource.url === "string")
    rows.push({ code: "@canonical", type: "uri", value: resource.url });
  if (containedEnabled && Array.isArray(resource.contained)) {
    for (let cIdx = 0; cIdx < resource.contained.length; cIdx++) {
      const child = resource.contained[cIdx];
      if (!child || typeof child !== "object" || typeof child.resourceType !== "string" || typeof child.id !== "string")
        continue;
      rows.push(...indexContainedChild(child, cIdx));
      const cText = child.text?.div && narrative(child.text.div);
      if (cText)
        rows.push({ code: `@c:${child.resourceType}:_text`, type: "string", value: cText, occurrence: cIdx });
      if (child.resourceType === "Communication") {
        for (const payload of child.payload ?? []) {
          if (payload?.contentString)
            rows.push({ code: "@c:Communication:_content", type: "string", value: payload.contentString, occurrence: cIdx });
        }
        rows.push({ ...contentTerm(child), code: "@c:Communication:@whole", occurrence: cIdx });
      }
    }
  }
  return rows;
}
