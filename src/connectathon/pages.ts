// Connectathon event and track pages as wiki pages (src/wiki/model.ts). Pure: used by the import,
// the page migration, the proxy (participation form on publish) and the screens.
//
// A track page (Composition, subject = the track Group, category home):
//   intro                 the short description (the lede under the title)
//   ## Links              a list: specs and Zulip, labelled by what they are (linkLabels.ts), the kickoff call's join link, Confluence page
//   ## Description        the long description
//   ## Roles              ### <role name> + description   -> the sign-up form's role choices
//   ## Scenarios          ### <scenario name> + description, roles and steps -> scenario choices
//   ## Prerequisites, ## Call for participants
//   ## Properties         page properties (src/blocks/properties.ts): Type, Work group, Kickoff, Leads
//   ## <title>            everything else on the Confluence page, one visible section per field
// An event page: intro = dates and format; ## Links; ## Key dates (a list, each item
// "YYYY-MM-DD[ – YYYY-MM-DD]: what happens", or "Not dated: …", details indented under it);
// ## Properties; ## Tracks (a live list of the pages made from the track template); one visible
// section per remaining field.
import { entryNames, listItems, pageComposition, sectionOf, stripHints, type NewPage, type Page, type Section } from "../wiki/model";
import { splitFirstSentence, type EventPage, type KeyDate, type LinkRef, type Track } from "./model";
import { participationQuestionnaire } from "./questionnaires";
import { fullUrl, labelLinks, linkLabel, ownText } from "./linkLabels";

/** Stable ids: the home page of a space Group, and an event's track template. */
export const homePageId = (groupId: string) => `page-${groupId}`.slice(0, 58);
export const trackTemplateId = (eventGroupId: string) => `template-${eventGroupId}-track`.slice(0, 58);

// ---------- dates ----------
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-09" -> "Dec 9, 2026" (fixed English format, so the page text is the same wherever it is written). */
export function dayText(iso?: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : iso ?? "";
}
/** "Dec 9, 2026" -> "2026-12-09". */
export function dayIso(text: string) {
  const m = /\b([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}), (\d{4})\b/.exec(text);
  const n = m ? MONTHS.indexOf(m[1]) : -1;
  return m && n >= 0 ? `${m[3]}-${String(n + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}` : undefined;
}
/** "12:00 PM ET" out of a kickoff time as written ("Wednesday, 12/9, at 12:00 PM ET (part of …)"). */
export function kickoffTime(time?: string) {
  if (!time) return "";
  const m = time.match(/\b\d{1,2}(?::\d{2})?\s*(?:[AaPp]\.?[Mm]\.?)(?:\s*(?:[A-Z]{2,4}T?|ET|CT|PT|UTC|GMT))?/);
  return m ? m[0] : time.length <= 24 ? time : "";
}

// ---------- writing ----------
const has = (s?: string) => Boolean(s && s.trim());
/** Not a placeholder left on the Confluence page ("TBD", "N/A", "-"). */
const real = (s?: string) => has(s) && !/^\s*(?:tbd|tba|n\/?a|none|-+|—|\?+)\s*\.?\s*$/i.test(s!) && !isTemplateText(s);
const esc = (s: string) => s.replace(/([\[\]])/g, "\\$1");
const link = (label: string, url: string, title?: string) => `[${esc(label)}](${url.replace(/ /g, "%20")}${title && title !== label ? ` "${title.replace(/"/g, "'")}"` : ""})`;
const bullets = (xs: string[]) => xs.filter(has).map((x) => `- ${x.trim().replace(/\n/g, "\n  ")}`).join("\n");
/** A visible section for one Confluence field, or nothing when it is empty or a placeholder. */
const field = (title: string, text?: string): Section[] => (real(text) ? [{ title, markdown: text!.trim() }] : []);
/** The Properties section: "Key: value" lines (src/blocks/properties.ts), shown in the page header. */
const props = (rows: [string, string | undefined][]): Section[] => {
  const xs = rows.filter(([, v]) => real(v)).map(([k, v]) => `- ${k}: ${v!.trim().replace(/\s*\n\s*/g, " ")}`);
  return xs.length ? [{ title: "Properties", code: "properties", markdown: xs.join("\n") }] : [];
};
const join = (...parts: (string | undefined)[]) => parts.filter(has).join("\n\n");
/** A link in running text: the page's own words, or what the link is when the page only has the URL. */
const refLink = (x: LinkRef) => (x.url ? link(ownText(x.label) ?? linkLabel(x.url, x.label), fullUrl(x.url), x.label) : x.label ?? "");
const refList = (xs: LinkRef[]) => bullets(xs.map(refLink));

/** Help text and placeholders from the "Propose a Track" template, left unfilled on a page. */
const TEMPLATE_TEXT: RegExp[] = [
  /Describe each type of system that could participate/i,
  /Describe the different scenarios participating systems can engage in/i,
  /^\s*Role \d+ Name:?\s*$/i,
  /^\s*Scenario Step \d+ Name:?\s*$/i,
  /^\s*(?:Action|Precondition|Success Criteria|Bonus point):?\s*$/i,
];
function isTemplateText(s?: string) { return Boolean(s && TEMPLATE_TEXT.some((re) => re.test(s))); }
const hint = (s: string) => `<!-- ${s.replace(/--/g, "—").trim()} -->`;

function stepText(st: Track["scenarios"][number]["steps"][number]) {
  // A field of several paragraphs or a list starts on the line after its label.
  const f = (name: string, v?: string) => (real(v) ? `**${name}:**${/\n/.test(v!.trim()) ? "\n\n" : " "}${v!.trim()}` : "");
  return [f("Action", st.action), f("Precondition", st.precondition), f("Success criteria", st.successCriteria), f("Bonus", st.bonus), f("Test scripts", st.testScripts)].filter(Boolean);
}

/** The sections of a track page, from a Track as imported (or as read from an old track page response). */
export function trackSections(t: Track, opts: { confluenceUrl?: string } = {}): Section[] {
  const k = t.kickoff || {};
  // Spec and Zulip links labelled by what they are; the track's own Confluence page goes last, after the kickoff.
  const labelled = labelLinks([...t.specifications, ...t.zulip, ...(opts.confluenceUrl ? [{ url: opts.confluenceUrl, fixed: "Confluence page" }] : [])]);
  const own = opts.confluenceUrl && labelled.at(-1)?.url === fullUrl(opts.confluenceUrl) ? labelled.splice(-1) : [];
  const links = [
    ...labelled.map((x) => link(x.label, x.url, x.title)),
    ...(k.link ? [link("Join the kickoff call", k.link)] : []),
    ...own.map((x) => link(x.label, x.url)),
  ];
  // Unfilled template rows stay in the source as hints: not shown, not sign-up choices.
  const placeholderRole = (r: Track["roles"][number]) => isTemplateText(r.name) && !has(r.description);
  const placeholderScenario = (s: Track["scenarios"][number]) => isTemplateText(s.name) && s.steps.every((st) => [st.action, st.successCriteria].every((v) => !has(v) || isTemplateText(v)));
  // The status is a note for editors (the page never showed it): kept in the source, not rendered.
  const status = (s?: string) => (s === "proposed" ? hint("Status: proposed (not yet agreed by the track)") : s === "confirmed" ? hint("Status: confirmed") : "");
  const roles: Section[] = t.roles.filter((r) => has(r.name) && !placeholderRole(r)).map((r) => ({ title: r.name.trim(), code: "role", markdown: join(r.description, status(r.status)) }));
  const scenarios: Section[] = t.scenarios.filter((s) => has(s.name) && !placeholderScenario(s)).map((s) => {
    const steps = s.steps.map(stepText).filter((x) => x.length);
    const stepsMd = steps.length === 1 ? steps[0].join("\n\n") : steps.map((x, i) => `${i + 1}. ${x.map((l) => l.replace(/\n/g, "\n   ")).join("\n\n   ")}`).join("\n\n");
    return { title: s.name.trim(), code: "scenario", markdown: join(s.description, s.roles.length ? `Roles: ${s.roles.join(", ")}` : "", stepsMd, status(s.status)) };
  });
  const placeholders = [
    ...t.roles.filter((r) => has(r.name) && placeholderRole(r)).map((r) => hint(`Template row left unfilled on the Confluence page: ${r.name}`)),
  ];
  const scenarioPlaceholders = t.scenarios.filter((s) => has(s.name) && placeholderScenario(s)).map((s) => hint(`Template row left unfilled on the Confluence page: ${s.name} ${s.steps.map((st) => [st.action, st.successCriteria].filter(Boolean).join(" ")).join(" ")}`));
  // The kickoff's date, time and join link are in the Links row; details keep only what isn't there.
  const kick = join(
    has(k.platform) ? `**Platform:** ${k.platform}` : "", has(k.meetingId) ? `**Meeting ID:** ${k.meetingId}` : "", has(k.passcode) ? `**Passcode:** ${k.passcode}` : "",
    k.recording ? `**Recording:** ${k.recording}` : "", has(k.slides) ? `**Agenda / slides:** ${k.slides}` : "",
  );
  const rest: Section[] = [
    ...field("Kickoff call", kick),
    ...field("Justification and objectives", t.justification),
    ...field("Clinical input requested", t.clinicalInput),
    ...field("Expected participants", bullets(t.expectedParticipants.filter(real))),
    ...field("Notes on the scenarios", t.scenarioNotes),
    ...field("Test scripts", t.testScripts),
    ...field("Testing tools", bullets(t.testingTools)),
    ...field("Security and privacy considerations", t.security),
    ...field("Related tracks", t.relatedTracks),
    ...field("Track report", t.trackReport ? refLink({ url: t.trackReport }) : t.trackReportText),
    ...field("Specifications without a link", refList(t.specifications.filter((x) => !x.url))),
    ...field("Zulip", refList(t.zulip.filter((x) => !x.url))),
    ...t.otherSections.flatMap((o) => field(o.heading || "Other", o.text)),
  ];
  return [
    ...(has(t.shortDescription) ? [{ code: "summary", markdown: t.shortDescription!.trim() }] : []),
    { title: "Links", code: "links", markdown: bullets(links) },
    ...props([["Type", t.type], ["Work group", t.workGroup], ["Kickoff", k.date ? `${k.date.slice(0, 10)}${kickoffTime(k.time) ? ` ${kickoffTime(k.time)}` : ""}` : undefined], ["Leads", t.leads.map((l) => l.name).filter(has).join(", ")]]),
    { title: "Description", code: "description", markdown: t.longDescription?.trim() ?? "" },
    { title: "Roles", code: "roles", markdown: placeholders.join("\n"), sections: roles },
    { title: "Scenarios", code: "scenarios", markdown: scenarioPlaceholders.join("\n"), sections: scenarios },
    ...(has(t.prerequisites) ? [{ title: "Prerequisites", markdown: t.prerequisites!.trim() }] : []),
    ...(has(t.callForParticipants) ? [{ title: "Call for participants", markdown: t.callForParticipants!.trim() }] : []),
    ...rest,
  ];
}

/**
 * The track page template: the standard headings with short hints (templates.json#trackTemplate).
 * Its Properties section declares the keys track pages have, with their types; `kickoffWindow` (the
 * event's kickoff dates) becomes the Kickoff property's window.
 */
export function trackTemplateSections(template: any, kickoffWindow?: { start: string; end: string }): Section[] {
  const help = (linkId: string, fallback: string) => {
    const f = (template?.fields || []).find((x: any) => x.linkId === linkId);
    return hint(f?.help && f.helpSource !== "observed" ? `${fallback} ${f.help}` : fallback);
  };
  return [
    { code: "summary", markdown: hint("Short description: one or two sentences on what the track tests. It is shown under the title.") },
    { title: "Links", code: "links", markdown: [hint("One link per line; they are shown in a row under the summary."), "- [IG (CI build)](https://build.fhir.org/ig/…)", "- [Zulip](https://chat.fhir.org/…)", "- [Join the kickoff call](https://…)"].join("\n") },
    { title: "Properties", code: "properties", markdown: [
      hint("Shown in the header and in the event's track list. The comment after each key is its type."),
      "- Type: <!-- text -->", "- Work group: <!-- text -->",
      `- Kickoff: <!-- date-time${kickoffWindow ? `; within ${kickoffWindow.start.slice(0, 10)} – ${kickoffWindow.end.slice(0, 10)}` : ""} -->`,
      "- Leads: <!-- people -->",
    ].join("\n") },
    { title: "Description", code: "description", markdown: help("longDescription", "What the track tests and why.") },
    { title: "Roles", code: "roles", markdown: help("roles", "One ### heading per system role (its name), then what that system does. The names are the sign-up choices."), sections: [{ title: "Role name", code: "role", markdown: hint("What a system in this role does.") }] },
    { title: "Scenarios", code: "scenarios", markdown: help("scenarios", "One ### heading per scenario, then its description (first sentence shown), the roles involved and the steps (action, precondition, success criteria)."), sections: [{ title: "Scenario name", code: "scenario", markdown: [hint("One sentence on the scenario."), "Roles: …", "**Action:** …", "**Success criteria:** …"].join("\n\n") }] },
    { title: "Prerequisites", markdown: help("prerequisites", "What participants need before the event.") },
    { title: "Call for participants", markdown: help("callForParticipants", "Who should come.") },
    { title: "Kickoff call", markdown: hint("Meeting ID, passcode, recording and slides (the date is the Kickoff property; the join link goes in Links).") },
    { title: "Expected participants", markdown: help("expectedParticipants", "Who you expect, and how many.") },
    { title: "Security and privacy considerations", markdown: help("security", "Anything participants must know about data and credentials. Never put credentials on the page.") },
  ];
}

function keyDateItem(d: KeyDate) {
  const [first, rest] = splitFirstSentence(d.label);
  const when = d.start ? `${d.start.slice(0, 10)}${d.end && d.end !== d.start ? ` – ${d.end.slice(0, 10)}` : ""}` : "Not dated";
  const head = `${when}: ${first || d.label}${d.link ? ` · ${link("Join", d.link)}` : ""}`;
  const more = [
    rest, d.asWritten && `As written: ${d.asWritten}`, d.audience && `For: ${{ "track-leads": "track leads", participants: "participants", everyone: "everyone" }[d.audience]}`,
    d.agenda.length ? `Agenda: ${d.agenda.join("; ")}` : "", d.notes,
    d.resources.length ? `Resources: ${d.resources.map(refLink).join(", ")}` : "",
  ].filter(has) as string[];
  return [`- ${head}`, ...more.map((m) => `  - ${m.replace(/\n+/g, " ")}`)].join("\n");
}

/** The event page's track list: an ordinary live list of the pages made from the track template. */
export const TRACK_LIST = "```pages\nfrom template \"Track page\"\nshow title, Leads, Kickoff, count(responses where page = row) as Sign-ups\n```";

export function eventSections(e: EventPage): Section[] {
  const dates = e.datesAsWritten ?? [dayText(e.start), e.end && e.end !== e.start ? dayText(e.end) : ""].filter(Boolean).join(" – ");
  const admin = join(e.administrator.name, e.administrator.role, e.administrator.emails.join(", "));
  const reg = join(e.registration.url ? link("Register", e.registration.url) : "", e.registration.earlyBird ? `Early-bird cut-off: ${dayText(e.registration.earlyBird)}` : "", e.registration.earlyBirdAsWritten, e.registration.fees);
  const rest: Section[] = [
    ...field("Registration", reg), ...field("Expectation of participants", e.expectation),
    ...field("Participant checklist", bullets(e.participantChecklist)), ...field("Track-lead checklist", bullets(e.leadChecklist)),
    ...field("Administrator", admin), ...field("Notes", e.notes),
    ...field("Quick links", bullets(e.links.map((l) => [refLink(l), l.note && `— ${l.note}`].filter(Boolean).join(" ")))),
  ];
  const keyDates = [...e.keyDates].sort((a, b) => (a.start ?? "9999").localeCompare(b.start ?? "9999"));
  return [
    ...(has(dates) || has(e.format) ? [{ code: "summary", markdown: [dates, e.format].filter(has).join(" · ") }] : []),
    { title: "Links", code: "links", markdown: e.url ? bullets([link("Confluence page", e.url)]) : "" },
    ...props([["Short name", e.shortName], ["Connectathon number", e.number != null ? String(e.number) : undefined], ["Status", e.status]]),
    { title: "Key dates", code: "key-dates", markdown: keyDates.map(keyDateItem).join("\n") },
    { title: "Tracks", markdown: TRACK_LIST },
    ...rest,
  ];
}

/** A home page Composition for a track or event Group. */
export function homePage(groupId: string, title: string, sections: Section[], fields: Partial<NewPage> = {}): any {
  return pageComposition({ id: homePageId(groupId), title, space: groupId, home: true, sections, ...fields });
}

// ---------- reading ----------
export interface TrackPageView {
  summary?: string; links: string[]; description?: string;
  roles: Section[]; scenarios: Section[];
  /** Sections without a code, in page order (Prerequisites, Call for participants, anything a lead adds). */
  others: Section[];

}
export function trackPageView(p: Page): TrackPageView {
  const md = (s?: Section) => (s ? stripHints(s.markdown) || undefined : undefined);
  const named = (s?: Section) => (s?.sections || []).filter((x) => (x.title ?? "").trim());
  return {
    summary: md(sectionOf(p, "summary")), links: listItems(sectionOf(p, "links")?.markdown).map((x) => x.text),
    description: md(sectionOf(p, "description")),
    roles: named(sectionOf(p, "roles")), scenarios: named(sectionOf(p, "scenarios")),
    others: p.sections.filter((s) => !s.code && s.title && stripHints(s.markdown)),
  };
}
export interface PageKeyDate { start?: string; end?: string; text: string; more: string }
export function keyDatesOf(p?: Page): PageKeyDate[] {
  return listItems(p && sectionOf(p, "key-dates")?.markdown).map(({ text, more }) => {
    const m = /^(\d{4}-\d{2}-\d{2})(?:\s*[–—-]\s*(\d{4}-\d{2}-\d{2}))?\s*:\s*([\s\S]*)$/.exec(text);
    if (m) return { start: m[1], end: m[2], text: m[3], more };
    return { text: text.replace(/^not dated\s*:\s*/i, ""), more };
  });
}

// ---------- sign-up form ----------
/** The track's participation form, from its page: the ### entries under Roles and Scenarios are the choices (free text without them). */
export function participationFromPage(trackGroupId: string, p: Pick<Page, "title" | "sections">) {
  return participationQuestionnaire(trackGroupId, p.title, entryNames(sectionOf(p, "roles")).filter(n => n !== "Role name"), entryNames(sectionOf(p, "scenarios")).filter(n => n !== "Scenario name"));
}
