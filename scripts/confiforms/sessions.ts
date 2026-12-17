import type { SessionDirectory } from "../../src/connectathon/schedule";
import { sessionTracks } from "../../src/connectathon/sessionTracks";
import { responseCollection } from "../../src/forms/collection";
import { canonicalOf, type Questionnaire, type QuestionnaireResponse } from "../../src/forms/model";
import { NS } from "../../src/model";
import type { ApprovedForms } from "./package";
import mappings from "./session-pages.json";

// The key is the Confluence session capture page, not its parent. Some forms
// live under Track Lead Resources, and option numbers change between events.
// Zones follow the capture instructions: UTC for 27, Mountain for US Realm,
// Eastern for the others (including May 2022, when Eastern observes DST).
type Review = {
  event: number;
  zone: string;
  tracks: Record<string, number>;
};
const reviewed: Readonly<Record<number, Review>> = mappings;
const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

// The overlay is an import decision only. The published pages own membership
// and lifecycle from then on. Aliases can resolve to one and the same track.
export function reviewedTracks(capture: number) {
  const e = mappings[String(capture) as keyof typeof mappings];
  const pages = new Set([...Object.values(e.tracks), ...e.additional, ...e.cancelled]);
  for (const omitted of e.exclude as number[]) {
    if (pages.has(omitted)) throw Error("Excluded page is also a track: " + omitted);
  }
  return {
    number: e.number,
    tracks: [...pages].map((id) => ({ id: "cf-" + id, cancelled: (e.cancelled as number[]).includes(id) })),
  };
}

// Resolve reviewed names and aliases only in this event. If a code now has
// incompatible labels, keep that track unlinked across the whole collection.
export function sessionLinks(pkg: ApprovedForms): Map<string, SessionDirectory> {
  const result = new Map<string, SessionDirectory>();
  const templates = new Map<string, Questionnaire>();
  const submissions = new Map<string, QuestionnaireResponse[]>();
  for (const { resource: r, scope } of pkg.resources) {
    if (scope !== "public") continue;
    if (r.resourceType === "Questionnaire" && r.url === NS + "/Questionnaire/cfm-connectathon-session-proposal")
      templates.set(r.id, r);
    if (r.resourceType !== "QuestionnaireResponse") continue;
    const id = responseCollection(r);
    if (!id) continue;
    if (!submissions.has(id)) submissions.set(id, []);
    submissions.get(id)!.push(r);
  }
  for (const grant of pkg.collections) {
    const review = reviewed[grant.storage];
    const q = templates.get(grant.form);
    if (!review || !q || grant.scope !== "public" || grant.access !== "all-records-and-fields") continue;
    const labels = new Map(Object.entries(review.tracks).map(([label, id]) => [normalize(label), "cf-" + id]));
    const options = new Map<string, string>();
    const targets = new Map<string, string | undefined>();
    const record = (key: string, candidate: string | undefined) => {
      const conflict = targets.has(key) && targets.get(key) !== candidate;
      targets.set(key, conflict ? undefined : candidate);
    };
    for (const option of q.item?.find((i) => i.linkId === "tracks")?.answerOption ?? []) {
      const coding = option.valueCoding;
      if (!coding?.code || !coding.display) continue;
      options.set(coding.code, coding.display);
    }
    for (const qr of submissions.get(grant.collection) ?? []) {
      if (qr.questionnaire !== canonicalOf(q)) continue;
      for (const { key, label } of sessionTracks(qr)) {
        const option = options.get(key);
        const candidate = labels.get(normalize(label === key && option ? option : label));
        record(key, option && labels.get(normalize(option)) !== candidate ? undefined : candidate);
      }
    }
    const tracks: Record<string, string> = Object.create(null);
    for (const key of [...targets.keys()].sort()) {
      const target = targets.get(key);
      if (target) tracks[key] = target;
    }
    result.set(grant.collection, { event: "cf-" + review.event, zone: review.zone, tracks });
  }
  return result;
}

// A reviewed session capture can have its own link buried in the imported
// checklist. Only replace links to that exact capture and the matching
// placeholder lines. Keep e.g. an external conference agenda intact.
export function localizeSchedule(markdown: string, event: string, capture: string) {
  const agenda = "[View proposed breakout sessions](/pages/" + event + "?sessions=1#sessions)";
  const id = capture.slice(3);
  return markdown
    .replace(
      /(\[[^\]\n]*\]\()https:\/\/confluence\.hl7\.org\/spaces\/[^/]+\/pages\/(\d+)(?:\/[^)\n]*)?\)/g,
      (original, label, page) => (page === id ? label + "/pages/" + capture + ")" : original),
    )
    .replace(/^- Schedule Break Out Sessions here \(link TBA\)\.$/gm, "- " + agenda + ".")
    .replace(
      /^- Connectathon Break Out Schedule — no link on page; checklist says 'Schedule Break Out Sessions here \(link TBA\)'$/gm,
      "- " + agenda,
    );
}
