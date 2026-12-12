// bun test src/connectathon
// The round-trip tests read the extracted Confluence data in data/connectathon/ (gitignored, so
// they are skipped where it is absent). The $validate test needs the test HAPI server
// (CONNECTATHON_FHIR, default http://localhost:8090/fhir) and is skipped when it is down.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { responseFrom } from "../forms/model";
import { checkForm } from "../forms/tree";
import { compositionToPage, entryNames, markdownToSections, pageComposition, sectionOf, sectionsToMarkdown, stripHints, type Page, type Section } from "../wiki/model";
import { exampleParticipation } from "./examples";
import { withWikiPlacement, TRACK_EVENT, eventPageOf, participantFromResponse, splitFirstSentence, type Track } from "./model";
import { participationQuestionnaire, PP } from "./questionnaires";
import { readProps, propSchema } from "../blocks/properties";
import { eventSections, keyDatesOf, participationFromPage, trackPageView, trackSections, trackTemplateSections } from "./pages";
import { eventFromSource, smartImagingTrack, trackFromSource } from "./source";
import { labelLinks, linkLabel, normalizeUrl } from "./linkLabels";
import { textToMarkdown } from "./text";

// ---------- data ----------
function findData(): string | undefined {
  for (let d = dirname(new URL(import.meta.url).pathname); d !== "/"; d = dirname(d)) if (existsSync(join(d, "data/connectathon/tracks.json"))) return join(d, "data/connectathon");
}
const DATA = process.env.CONNECTATHON_DATA ?? findData();
const load = (f: string) => JSON.parse(readFileSync(join(DATA!, f), "utf8"));
const hasData = Boolean(DATA && existsSync(join(DATA, "tracks.json")));
const templates = hasData ? load("templates.json") : {};
const tracksJson = hasData ? load("tracks.json") : { tracks: [] };
const eventJson = hasData ? load("event.json") : {};
const smart = hasData ? load("smart-imaging.json") : {};

const BASE = process.env.CONNECTATHON_FHIR ?? "http://localhost:8090/fhir";
const up = await fetch(`${BASE}/metadata?_summary=true`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);

// ---------- the sign-up form ----------
describe("participation form", () => {
  const q = participationQuestionnaire("trk", "Example track", ["Client", "Server", "Client"], ["Read a patient", "Search"]);

  test("passes the builder's checks", () => {
    expect(checkForm(q)).toEqual([]);
    expect(q.url).toBe(`https://stoke.exe.xyz/fhir/Questionnaire/${q.id}`);
  });

  test("choices are the track's roles and scenarios, with unique stable codes", () => {
    const roles = q.item!.find((i) => i.linkId === PP.roles)!;
    expect(roles.type).toBe("choice");
    expect(roles.answerOption!.map((o) => o.valueCoding!.code)).toEqual(["client", "server", "client-2"]);
    expect(q.useContext![0].valueReference.reference).toBe("Group/trk");
    // no roles yet -> free text
    const q2 = participationQuestionnaire("trk", "Empty", [], []);
    expect(q2.item!.find((i) => i.linkId === PP.roles)!.type).toBe("string");
  });

  test("from a page: the ### entries under Roles and Scenarios; free text without those headings", () => {
    const md = "Intro\n\n## Roles\n\n### Client\nReads.\n\n### Server\n\n## Scenarios\n\n### Read a patient\n";
    const p = participationFromPage("trk", { title: "T", sections: markdownToSections(md) });
    expect(p.item!.find((i) => i.linkId === PP.roles)!.answerOption!.map((o) => o.valueCoding!.display)).toEqual(["Client", "Server"]);
    expect(p.item!.find((i) => i.linkId === PP.scenarios)!.answerOption!.map((o) => o.valueCoding!.display)).toEqual(["Read a patient"]);
    const blank = participationFromPage("trk", { title: "T", sections: trackTemplateSections({}) });
    for (const key of [PP.roles, PP.scenarios]) expect(blank.item!.find(i => i.linkId === key)!.answerOption).toBeUndefined();
    const none = participationFromPage("trk", { title: "T", sections: markdownToSections("Just text\n\n## Notes\n\nNothing") });
    expect(none.item!.find((i) => i.linkId === PP.roles)!.type).toBe("string");
  });

  test.skipIf(!up)("HAPI $validate accepts it", async () => {
    const { useContext: _u, ...body } = q; // the test Group may not exist on the server
    const oo: any = await (await fetch(`${BASE}/Questionnaire/$validate`, { method: "POST", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" }, body: JSON.stringify(body) })).json();
    expect((oo.issue || []).filter((i: any) => i.severity === "error" || i.severity === "fatal").map((i: any) => i.diagnostics)).toEqual([]);
  }, 30000);
});

// ---------- pages ----------
describe.skipIf(!hasData)("track and event pages", () => {
  const tracks: { id: string; t: Track; url: string }[] = tracksJson.tracks.map((x: any) => ({ id: x.confluencePageId as string, t: trackFromSource(x, templates), url: x.url as string }));
  const asPage = (sections: Section[]): Page => compositionToPage(pageComposition({ id: "p", title: "T", space: "g", sections }));

  test("26 tracks; every page survives Composition and Markdown round trips", () => {
    expect(tracks.length).toBe(26);
    for (const { t, url } of tracks) {
      const sections = trackSections(t, { confluenceUrl: url });
      const p = asPage(sections);
      const md = sectionsToMarkdown(p.sections);
      expect(sectionsToMarkdown(markdownToSections(md))).toBe(md);
      // The sign-up choices are the role and scenario names.
      expect(entryNames(sectionOf(p, "roles"))).toEqual(t.roles.filter((r) => r.name && !/^Role \d+ Name:?$/.test(r.name)).map((r) => r.name.trim()));
    }
  });

  test("an unfilled template row is a hint, not a role", () => {
    const ohia = tracks.find((x: any) => x.id === "498539107")!;
    const p = asPage(trackSections(ohia.t));
    expect(entryNames(sectionOf(p, "roles"))).toEqual([]);
    expect(sectionOf(p, "roles")!.markdown).toContain("<!--");
    expect(trackPageView(p).roles).toEqual([]);
  });

  test("the view reads summary, links, roles and scenarios; the kickoff is a typed property", () => {
    const pct = tracks.find((x: any) => x.id === "498545176")!;
    const p = asPage(trackSections(pct.t, { confluenceUrl: pct.url }));
    const v = trackPageView(p);
    expect(v.summary).toBe(pct.t.shortDescription);
    expect(v.links[0]).toMatch(/^\[IG \(published\)\]\(/);
    expect(v.links.at(-1)).toBe(`[Confluence page](${pct.url})`);
    const schema = propSchema(sectionOf({ sections: trackTemplateSections(templates.trackTemplate, { start: "2026-12-08", end: "2026-12-18" }) }, "properties")!.markdown);
    const props = readProps(sectionOf(p, "properties")!.markdown, schema).values;
    expect(props.find((x) => x.key === "kickoff")).toMatchObject({ type: "date-time", ok: true, index: [pct.t.kickoff.date!.slice(0, 10)] });
    expect(v.links.some((x) => /^Kickoff /.test(x))).toBe(false);
    expect(v.roles.map((r) => r.title)).toEqual(pct.t.roles.map((r) => r.name));
    expect(v.scenarios.length).toBe(pct.t.scenarios.length);
    // Nothing is collapsed: type, work group, kickoff and leads are header properties, the rest are
    // visible sections, and nothing repeats the header.
    if (pct.t.type) expect(props.find((x) => x.key === "type")?.text).toBe(pct.t.type.trim().replace(/\s*\n\s*/g, " "));
    const titles = v.others.map((x) => x.title);
    expect(titles).not.toContain("Track details");
    expect(titles.some((t) => /as written/i.test(t ?? ""))).toBe(false);
    expect(v.others.every((x) => !/Emails as written/.test(x.markdown) && !/^\s*(?:-\s*)?TBD\s*$/i.test(x.markdown))).toBe(true);
  });

  test("SMART Imaging: the summary says it runs as its own virtual session (as scripts/narrow-to-connectathon.ts writes it)", () => {
    expect(smartImagingTrack(smart, eventJson.dates).shortDescription).toStartWith("Runs as a virtual session on Jan 21, 2027, 10:00–12:00 and 13:00–14:00 ET (separate from the Jan 12–14 event days). Test ");
  });

  test("SMART Imaging: 8 proposed roles", () => {
    const p = asPage(trackSections(smartImagingTrack(smart)));
    expect(entryNames(sectionOf(p, "roles")).length).toBe(8);
    expect(sectionOf(p, "roles")!.sections!.every((r) => r.markdown.includes("<!-- Status: proposed"))).toBe(true);
  });

  test("no import bookkeeping (basis, source page ids) in page text", () => {
    const md = [
      sectionsToMarkdown(trackSections(smartImagingTrack(smart, eventJson.dates))),
      sectionsToMarkdown(eventSections(eventFromSource(eventJson))), ...tracks.map(({ t, url }) => sectionsToMarkdown(trackSections(t, { confluenceUrl: url }))),
    ].join("\n");
    expect(md).not.toMatch(/source \d{6,}|Source: \d|\b(stated|inferred|derived)\b[;)]|Derived;|Drafted by the import|smart-imaging\.json|expected implementer per/i);
    expect(md).not.toMatch(/\[Spec( \d+)?\]|\[Zulip \d+\]/);
  });

  test("event key dates: dated items in order, with their Join links", () => {
    const e = eventFromSource(eventJson);
    const ds = keyDatesOf(asPage(eventSections(e)));
    expect(ds.length).toBe(e.keyDates.length);
    expect(ds.filter((d) => d.start).map((d) => d.start)).toEqual(e.keyDates.filter((d) => d.start).map((d) => d.start!.slice(0, 10)).sort());
    expect(ds.filter((d) => /\[Join\]/.test(d.text)).length).toBe(e.keyDates.filter((d) => d.link).length);
  });

  test("the track template has the page's headings and only hints as text", () => {
    const tpl = trackTemplateSections(templates.trackTemplate);
    // The coded sections match a real track page; the template's other headings are fields a track page can have.
    const page = trackSections(tracks[0].t, { confluenceUrl: "https://x" });
    expect(tpl.filter((s) => s.code && s.title).map((s) => s.title)).toEqual(page.filter((s) => s.code && s.title).map((s) => s.title));
    const fieldTitles = new Set(tracks.flatMap((x: any) => trackSections(x.t, {}).filter((s) => s.title && !s.code).map((s) => s.title)));
    for (const s of tpl.filter((s) => s.title && !s.code)) expect(fieldTitles.has(s.title)).toBe(true);
    expect(stripHints(tpl[0].markdown)).toBe("");
  });

  test.skipIf(!up)("HAPI $validate accepts the pages (no errors)", async () => {
    const pages = [
      ...tracks.slice(0, 5).map(({ t, url }: any) => pageComposition({ title: "T", space: "g", sections: trackSections(t, { confluenceUrl: url }), author: "u-you" })),
      pageComposition({ title: "E", space: "g", sections: eventSections(eventFromSource(eventJson)), author: "u-you" }),
      pageComposition({ title: "Track page", space: "g", type: "wiki-template", sections: trackTemplateSections(templates.trackTemplate), author: "u-you" }),
    ];
    for (const c of pages) {
      const { subject: _s, author: _a, attester: _t, ...body } = c; // the test Group and person may not exist
      const oo: any = await (await fetch(`${BASE}/Composition/$validate`, { method: "POST", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" }, body: JSON.stringify({ ...body, author: [{ display: "Someone" }] }) })).json();
      expect((oo.issue || []).filter((i: any) => i.severity === "error" || i.severity === "fatal").map((i: any) => i.diagnostics)).toEqual([]);
    }
  }, 60000);
});

// ---------- link labels ----------
describe("link labels", () => {
  test("by what the link is", () => {
    expect(linkLabel("https://build.fhir.org/ig/HL7/sdc/", "Spec")).toBe("IG (CI build)");
    expect(linkLabel("build.fhir.org/ig/HL7/physical-activity", "Current build of the IG")).toBe("IG (CI build)");
    expect(linkLabel("https://hl7.org/fhir/us/davinci-pct/STU2.0.1/")).toBe("IG (published)");
    expect(linkLabel("http://hl7.org/fhir/uv/ips")).toBe("IG (published)");
    expect(linkLabel("https://jira.hl7.org/browse/PSS-2803", "PSS-2803")).toBe("Project proposal PSS-2803");
    expect(linkLabel("https://chat.fhir.org/#narrow/stream/179255-questionnaire")).toBe("Zulip");
    expect(linkLabel("https://confluence.hl7.org/spaces/FHIR/pages/498545176")).toBe("Confluence page");
    expect(linkLabel("https://github.com/HL7-FAST/", "Reference Implementations")).toBe("GitHub");
  });
  test("otherwise the page's text if short and meaningful, else the host", () => {
    expect(linkLabel("https://inferno.healthit.gov/test-kits/us-quality-core/", "Inferno US Quality Core Test Kit")).toBe("Inferno US Quality Core Test Kit");
    expect(linkLabel("https://www.hl7.org/fhir/overview.html", "FHIR Overview")).toBe("FHIR Overview");
    expect(linkLabel("https://www.cdc.gov/nhsn/x.html", "here")).toBe("cdc.gov");
    expect(linkLabel("https://www.cdc.gov/nhsn/x.html", "https://www.cdc.gov/nhsn/x.html")).toBe("cdc.gov");
    expect(linkLabel("https://example.org/a", "A very long link text that goes on well past forty characters")).toBe("example.org");
  });
  test("same URL once; same labels told apart by the page's text, then the URL, then a number", () => {
    expect(normalizeUrl("http://www.hl7.org/fhir/us/ndh/index.html#x")).toBe(normalizeUrl("https://hl7.org/fhir/us/ndh/"));
    expect(normalizeUrl("https://chat.fhir.org/#narrow/stream/1-a")).not.toBe(normalizeUrl("https://chat.fhir.org/#narrow/stream/2-b"));
    const ls = labelLinks([
      { label: "CRD", url: "https://hl7.org/fhir/us/davinci-crd/" }, { label: "Spec", url: "http://hl7.org/fhir/us/davinci-crd" },
      { url: "https://hl7.org/fhir/us/davinci-dtr/" }, { url: "https://chat.fhir.org/#narrow/channel/231245-testing/topic/Connectathon.2044.20Testing" },
      { label: "Previous", url: "https://confluence.hl7.org/spaces/FHIR/pages/1/Old" }, { url: "https://confluence.hl7.org/spaces/FHIR/pages/2", fixed: "Confluence page" },
    ]);
    expect(ls.map((l) => l.label)).toEqual(["IG (published): CRD", "IG (published): davinci-dtr", "Zulip", "Confluence page: Previous", "Confluence page"]);
    expect(ls[0].title).toBe("CRD");
    expect(labelLinks([{ url: "https://x.org/a" }, { url: "https://x.org/a/b?q=1" }]).map((l) => l.label)).toEqual(["x.org: a", "x.org: b"]);
    expect(labelLinks([{ url: "https://x.org/" }, { url: "https://x.org/?q=1" }]).map((l) => l.label)).toEqual(["x.org", "x.org 2"]);
  });
});

// ---------- field text to Markdown ----------
describe("textToMarkdown", () => {
  test("the PCT description: a lead-in and its items become a list", () => {
    const pct = [
      "This is to test and demonstrate implementation of the published Da Vinci PCT STU 2 including GFE Packets, AEOB Packets, and Multi-provider GFE Coordination. More specifically:",
      "Test the profiles specified in the IG",
      "Test workflow for GFE Coordination ",
      "Test the request/response of the Advanced Explanation of Benefits (AEOB) API which includes the Good Faith Estimates (GFE)",
      "Test Subscriptions capabilities for Task and Packet notifications",
      "Advance testing with additional partners from pilot milestones 1 and 2",
      "Through testing, validate PCT-defined GFE data can effectively be shared to enable accurate AEOB creation",
      "Test Error Handling and non-happy path GFE submission",
    ].join("\n");
    expect(textToMarkdown(pct)).toBe([
      "This is to test and demonstrate implementation of the published Da Vinci PCT STU 2 including GFE Packets, AEOB Packets, and Multi-provider GFE Coordination. More specifically:",
      "",
      "- Test the profiles specified in the IG",
      "- Test workflow for GFE Coordination",
      "- Test the request/response of the Advanced Explanation of Benefits (AEOB) API which includes the Good Faith Estimates (GFE)",
      "- Test Subscriptions capabilities for Task and Packet notifications",
      "- Advance testing with additional partners from pilot milestones 1 and 2",
      "- Through testing, validate PCT-defined GFE data can effectively be shared to enable accurate AEOB creation",
      "- Test Error Handling and non-happy path GFE submission",
    ].join("\n"));
  });
  test("paragraphs stay paragraphs; a line broken mid-sentence is joined", () => {
    expect(textToMarkdown("First paragraph ends here.\nSecond paragraph is\nwrapped in the middle.")).toBe("First paragraph ends here.\n\nSecond paragraph is wrapped in the middle.");
  });
  test("a title and its sentences; three unfinished short lines; the last item may end with a stop", () => {
    expect(textToMarkdown("Advance End-to-End Testing\nExpand testing beyond conformance.\nExplore the prototype.")).toBe("Advance End-to-End Testing\n\n- Expand testing beyond conformance.\n- Explore the prototype.");
    expect(textToMarkdown("Intro sentence.\nCanon\nEpic\nOptum")).toBe("Intro sentence.\n\n- Canon\n- Epic\n- Optum");
    expect(textToMarkdown("Use cases:\nScreening,\nReferral\nClosure.")).toBe("Use cases:\n\n- Screening,\n- Referral\n- Closure.");
  });
  test("markers kept: numbered stay numbered, bullets under a numbered item nest, • and a) become bullets", () => {
    expect(textToMarkdown("1. Create with:\n- Task.code: x\n- Task.status: ready\n2. Submit")).toBe("1. Create with:\n   - Task.code: x\n   - Task.status: ready\n2. Submit");
    expect(textToMarkdown("• one\na) two")).toBe("- one\n- two");
  });
  test("a nested list run onto its lead-in is split; <Placeholders> are escaped, links are not", () => {
    expect(textToMarkdown("Areas of interest include:SMART on FHIR\nAuthentication between payers\nAuthentication within workflows")).toBe("Areas of interest include:\n\n- SMART on FHIR\n- Authentication between payers\n- Authentication within workflows");
    expect(textToMarkdown("<Patient> sends to <https://x.org/a> and <a@b.org>")).toBe("\\<Patient> sends to <https://x.org/a> and <a@b.org>");
  });
});

// ---------- first sentences ----------
describe("splitFirstSentence", () => {
  test("ends at the first full stop, not after an abbreviation", () => {
    expect(splitFirstSentence("Dr. Patricia Primary recommends an MRI. Eve visits Dr. Curie.")).toEqual(["Dr. Patricia Primary recommends an MRI.", "Eve visits Dr. Curie."]);
    expect(splitFirstSentence("Picks a role, e.g. a client. Then tests.")).toEqual(["Picks a role, e.g. a client.", "Then tests."]);
  });
  test("ends at a line break; text without a stop is one sentence", () => {
    expect(splitFirstSentence("Objectives include:\nTesting forms")).toEqual(["Objectives include:", "Testing forms"]);
    expect(splitFirstSentence("Knowledge of the IG")).toEqual(["Knowledge of the IG", ""]);
    expect(splitFirstSentence(undefined)).toEqual(["", ""]);
  });
});

// ---------- the SMART Imaging example sign-ups ----------
describe.skipIf(!hasData)("SMART Imaging example sign-ups", () => {
  if(!hasData)return;
  const qP = participationFromPage("sia", { title: "SMART Imaging Access", sections: trackSections(smartImagingTrack(smart)) });
  const parts = exampleParticipation().map((e) => participantFromResponse({ ...responseFrom(qP, e.values), id: e.id, authored: e.authored, author: { reference: `Practitioner/${e.author}` } }));
  test("4 example systems whose roles resolve to the form's options", () => {
    expect(parts.length).toBe(4);
    expect(parts.every((p) => p.example)).toBe(true);
    for (const p of parts) for (const c of p.roles) expect(c.code).toBeTruthy();
    expect(new Set(parts.map((p) => p.org)).size).toBe(3);
  });
});

test("Confluence owns the tree while the event importer owns the track", () => {
  const page = (parent: string, order: number) => pageComposition({
    title: "Track", parent, order, space: "host", author: "lead", sections: [],
  });
  const track = page("event", 1);
  track.extension.push({ url: TRACK_EVENT, valueReference: { reference: "Composition/event" } });
  const placed = withWikiPlacement(track, page("new-parent", 7));
  expect(compositionToPage(placed).parent).toBe("new-parent");
  expect(compositionToPage(placed).order).toBe(7);
  expect(eventPageOf(placed)).toBe("Composition/event");
  expect(withWikiPlacement(track, placed)).toEqual(placed);
});
