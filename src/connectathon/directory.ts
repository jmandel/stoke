import { parseWhen, propLines, propsOf } from "../blocks/properties";
import { contentOf, type Page, type Section } from "../wiki/model";
import { eventPageOf, importSourceOf, participantFromResponse } from "./model";
import { participationUrl } from "./questionnaires";
import type { QuestionnaireResponse } from "../forms/model";

export function submittedSystems(rows: QuestionnaireResponse[], pageId: string) {
  return rows.filter(
    (qr) =>
      qr.subject?.reference === "Composition/" + pageId &&
      qr.questionnaire?.split("|")[0] === participationUrl(pageId) &&
      (qr.status === "completed" || qr.status === "amended") &&
      !participantFromResponse(qr).example,
  );
}

export function directorySearch(eventId: string) {
  return "Composition?track-event=" + encodeURIComponent("Composition/" + eventId) +
    "&status=final,amended&category:not=archived&_elements=title,status,extension,subject&_count=100";
}

export function trackCancelled(c: any) {
  return propsOf(c).some(p => p.key === "track-status" && /^cancelled$/i.test(p.text.trim()));
}

export function directoryEntry(resource: any, eventId: string) {
  if (eventPageOf(resource) !== "Composition/" + eventId || !["final", "amended"].includes(resource.status)) return;
  const props = propsOf(resource);
  const get = (key: string) => props.find((p) => p.key === key)?.text || "";
  const kickoff = get("kickoff");
  const title: string = resource.title || resource.id;
  const source = importSourceOf(resource);
  const example = /\(example\)$/i.test(title) && /smart-imaging\.json/i.test(source?.note || "");
  const imported = Boolean(!example && source?.pageId);
  const leads = get("leads"),
    group = get("work-group") || get("submitted-by");
  return {
    id: String(resource.id),
    title,
    kickoff,
    leads,
    group,
    example,
    imported,
    cancelled: trackCancelled(resource),
    search: [title, group, leads, get("type")].join(" ").toLowerCase(),
  };
}

const is = (s: Section, name: string) => s.code === name || s.title?.trim().toLowerCase() === name;
const kickoffLink = /^(\s*[-*+]\s+\[Join the kickoff call\]\()([^\s]+)(\)\s*)$/im;
const kickoffRows = (section: Section) => propLines(section.markdown).filter((p) => p.label.toLowerCase() === "kickoff");
export function kickoffOf(page: Pick<Page, "sections">) {
  const section = page.sections.find((s) => is(s, "properties"));
  const links = page.sections.find((s) => is(s, "links"));
  const when = section ? kickoffRows(section)[0]?.value || "" : "";
  const match = kickoffLink.exec(links?.markdown || "");
  // Older track templates seeded a literal ellipsis that fails browser URL validation.
  const link = match?.[2] === "https://…" ? "" : match?.[2] || "";
  const day = parseWhen(when)?.day || parseWhen(when.slice(0, 10))?.day || "";
  return { when, day, time: day && when.startsWith(day) ? when.slice(day.length).replace(/^T/, "").trim() : "", link };
}

export function safeMeetingLink(value: string) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !/[\s<>]/.test(value);
  } catch {
    return false;
  }
}

/** Modify the ordinary page properties and join link in the *current* shared
 * draft, preserving other edits, property hints, scenarios and page placement. */
export function withKickoff(page: Page, day: string, time: string, link: string) {
  const result = contentOf(page);
  const sections = structuredClone(result.sections);
  result.sections = sections;
  const unique = (name: string) => {
    const list = sections.filter((s) => is(s, name));
    if (list.length > 1) throw Error("Multiple " + name + " sections. Edit the page directly.");
    return list[0];
  };
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !parseWhen(day) || new Date(day + "T12:00:00Z").toISOString().slice(0, 10) !== day)
    throw Error("Choose a calendar date.");
  const old = kickoffOf(page);
  const when = [day, time.trim()].filter(Boolean).join(" ");
  if (
    time.trim() &&
    when !== old.when &&
    (!/^\d{1,2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?(?:\s*(?:[A-Za-z]{1,5}|[+-]\d{2}:?\d{2}))?$/i.test(time.trim()) ||
      !parseWhen(when)?.time)
  )
    throw Error("Enter a time such as 10:30 AM ET, or leave time blank.");
  let props = unique("properties");
  if (!props) {
    props = { title: "Properties", code: "properties", markdown: "" };
    sections.push(props);
  }
  const rows = kickoffRows(props);
  if (rows.length > 1) throw Error("Several kickoff dates are listed. Edit the page directly.");
  const row = rows[0];
  if (row) {
    const md = props.markdown;
    props.markdown =
      md.slice(0, row.valueFrom) +
      (md[row.valueFrom - 1] === ":" ? " " : "") +
      when +
      (md[row.valueTo] === "<" ? " " : "") +
      md.slice(row.valueTo);
  } else props.markdown = [props.markdown, "- Kickoff: " + when].filter(Boolean).join("\n");
  const hasRow = sections.some(s=>is(s,"links") && kickoffLink.test(s.markdown));
  if (link !== old.link || (hasRow && !old.link)) {
    if (link && !safeMeetingLink(link)) throw Error("Use an HTTP or HTTPS link without credentials.");
    let links = unique("links");
    if (!links) {
      links = { title: "Links", code: "links", markdown: "" };
      sections.push(links);
    }
    const url = link.replaceAll("(", "%28").replaceAll(")", "%29");
    if (hasRow)
      links.markdown = links.markdown.replace(kickoffLink, (_, prefix, _prev, suffix) =>
        url ? prefix + url + suffix : "",
      );
    else links.markdown = [links.markdown, "- [Join the kickoff call](" + url + ")"].filter(Boolean).join("\n");
  }
  return result;
}
