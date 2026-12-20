import { describe, expect, test } from "bun:test";
import { embedsOf, hasAside, splitAsides, stripAside, mentionsOf, namedInEmbed, pageLinksOf, renameRefs, sectionText, splitBlocks, transclusionsOf } from "./model";
import { parseWhen, parseWindow, propSchema, readProps, typeProp, propExtension, propsOf, didYouMean, renamePropLabel } from "./properties";
import { actionItems, assignIds, checklistItems, tickInMarkdown, actionExtension, actionsOf } from "./checklist";
import { resolveEmbed, resultCsv, type IO, type ResolveCtx } from "./resolve";
import { stampPage } from "./stamp";
import { compileQuery, parseQuery, relDate } from "../query";
import { pageComposition, markdownToSections, sectionsToMarkdown, compositionToPage } from "../wiki/model";
import { renderBlocks } from "./render";
import { CS_STATE, EXT, joinTracker, type Tracker } from "../model";
import { BASIC } from "../workflow/templates";
const TR: Tracker = joinTracker({ id: "tr-sia", key: "SIA", name: "SIA", counter: 2, workflow: BASIC.workflow.id, fieldSet: BASIC.fieldSet.id }, BASIC.workflow, BASIC.fieldSet);

const users = [{ id: "u-anne", name: "Anne Example", login: "anne" }, { id: "u-bob", name: "Bob Builder", login: "bob" }];
const person = (h: string) => users.find((u) => u.login === h.replace(/^@/, "") || u.name.toLowerCase() === h.toLowerCase())?.id;

describe("blocks: the side column", () => {
  const md = "Intro\n\n## Mission\n\nText\n\n## Co-Chairs {aside}\n\n@anne\n\n```pages\nin this space\nlimit 5\n```\n\n## Call info\n\nMondays\n\n```\n## Not a heading {aside}\n```";
  test("`## … {aside}` sections are the side column, in source order; the rest is the main column; code is left alone", () => {
    const { main, aside } = splitAsides(md);
    expect(aside).toBe("## Co-Chairs\n\n@anne\n\n```pages\nin this space\nlimit 5\n```");
    expect(main).toContain("## Call info\n\nMondays");
    expect(main).toContain("## Not a heading {aside}"); // inside a code fence
    expect(embedsOf(aside)[0]).toMatchObject({ kind: "pages", limit: 5 });
    expect(hasAside(md)).toBe(true);
    expect(hasAside("## x\n\n```\n## y {aside}\n```")).toBe(false);
    expect(stripAside("## A {aside}\n\ntext")).toBe("## A\n\ntext");
  });
  test("sections: the title without the marker, display aside, round-tripped through FHIR", () => {
    const secs = markdownToSections(md);
    expect(secs.map((x) => [x.title, x.display])).toEqual([[undefined, undefined], ["Mission", undefined], ["Co-Chairs", "aside"], ["Call info", undefined]]);
    const c = pageComposition({ id: "p", title: "Home", space: "g", sections: secs });
    const s = c.section.find((x: any) => x.title === "Co-Chairs");
    expect(s.extension).toContainEqual({ url: "https://stoke.exe.xyz/fhir/StructureDefinition/section-display", valueCode: "aside" });
    expect(sectionsToMarkdown(compositionToPage(c).sections)).toBe(sectionsToMarkdown(secs));
    expect(sectionsToMarkdown(secs)).toContain("## Co-Chairs {aside}\n");
  });
});

describe("blocks: parsing", () => {
  const md = [
    "Intro with @anne and [[Other page#Scope]].",
    "",
    "```pages",
    "from template \"Track page\"",
    "Status = Scheduled",
    "ORDER BY Kickoff DESC",
    "show title, Leads, Kickoff",
    "```",
    "",
    "![[Antitrust statement]]",
    "",
    "```js",
    "![[not a transclusion]] @nobody",
    "```",
    "",
    "```issues",
    "space = SIA AND form = \"Bug report\"",
    "```",
  ].join("\n");
  test("live lists: kind, query lines ANDed, ORDER BY, show line with offsets", () => {
    const es = embedsOf(md);
    expect(es.map((e) => e.kind)).toEqual(["pages", "issues"]);
    expect(es[0].query).toBe(`(from template "Track page") AND (Status = Scheduled)`);
    expect(es[0].order).toBe("ORDER BY Kickoff DESC");
    expect(es[0].show).toEqual(["title", "Leads", "Kickoff"]);
    for (const s of es[0].showSpans!) expect(md.slice(s.from, s.to)).toBe(s.name);
    expect(md.slice(es[0].bodyFrom, es[0].bodyTo)).toBe(es[0].body);
  });
  test("transclusions only on their own line, never inside other code", () => {
    expect(transclusionsOf(md).map((t) => t.ref)).toEqual(["Antitrust statement"]);
    expect(splitBlocks(md).map((b) => b.type)).toEqual(["md", "embed", "md", "transclude", "md", "embed"]);
  });
  test("links, mentions and names outside code", () => {
    expect(pageLinksOf(md)).toEqual([{ ref: "Other page#Scope", page: "Other page", section: "Scope" }]);
    expect(mentionsOf(md)).toEqual(["anne"]);
    expect(namedInEmbed(embedsOf(md)[0])).toEqual([{ kind: "template", name: "Track page" }]);
    expect(namedInEmbed(embedsOf(md)[1])).toEqual([{ kind: "form", name: "Bug report" }]);
  });
  test("renaming a page rewrites its references, sections kept", () => {
    expect(renameRefs("See [[Old#A]] and ![[old]] but not [[Older]].", "Old", "New")).toBe("See [[New#A]] and ![[New]] but not [[Older]].");
  });
  test("a section by title, sub-sections included", () => {
    const secs = markdownToSections("Intro\n\n## Roles\n\nText\n\n### Client\n\nDoes things\n\n## Scope\n\nWide");
    expect(sectionText(secs, "scope")).toBe("Wide");
    expect(sectionText(secs, "Roles")).toBe("Text\n\n### Client\n\nDoes things");
    expect(sectionText(secs, "Client")).toBe("Does things");
    expect(sectionText(secs, "Nope")).toBeUndefined();
  });
});

describe("the query language: page scopes", () => {
  test("scopes parse as clauses", () => {
    expect(parseQuery(`under this page AND in this space AND from template "Track page"`).root).toEqual({ kind: "and", items: [
      { kind: "clause", field: "under", op: "=", values: ["this page"] },
      { kind: "clause", field: "space", op: "=", values: ["this space"] },
      { kind: "clause", field: "template", op: "=", values: ["Track page"] },
    ] });
  });
  test("issues: `in this space` is the page's space; page scopes are refused", () => {
    const ctx = { me: "u-me", thisSpace: "sia", userByName: (s: string) => s, sprintByName: (s: string) => s, issueIdByKey: () => undefined, trackers: [TR], spaceIdByKey: (k: string) => (k.toUpperCase() === "SIA" ? "g-sia" : undefined) };
    expect(compileQuery("in this space AND status != Done", ctx).query).toContain("space=Group/g-sia");
    expect(() => compileQuery("under this page", ctx)).toThrow(/pages list/);
    expect(() => compileQuery("in this space", { ...ctx, thisSpace: undefined })).toThrow(/page in a space/);
  });
});

describe("page properties", () => {
  const schema = propSchema([
    "- Type: <!-- choice: Test an IG | Education -->",
    "- Kickoff: <!-- date-time; within Dec 8–18, 2026 -->",
    "- Leads: <!-- people -->",
    "- Size: <!-- number -->",
    "- Spec: <!-- link -->",
    "- Notes:",
  ].join("\n"));
  test("a template declares keys and types in hints (no hint: text)", () => {
    expect(schema.map((d) => [d.key, d.type])).toEqual([["type", "choice"], ["kickoff", "date-time"], ["leads", "people"], ["size", "number"], ["spec", "link"], ["notes", "text"]]);
    expect(schema[1].within).toEqual({ start: "2026-12-08", end: "2026-12-18" });
    expect(parseWindow("2026-12-08 – 2026-12-18")).toEqual({ start: "2026-12-08", end: "2026-12-18" });
    expect(parseWindow("Dec 28 – Jan 3, 2027")).toEqual({ start: "2026-12-28", end: "2027-01-03" });
  });
  test("values are typed; what does not fit is kept as text and flagged", () => {
    const md = ["- Type: test an ig", "- Kickoff: 2026-12-09 12:00 PM ET", "- Leads: @anne, Bob Builder", "- Size: twelve", "- Spec: [IG](https://example.org/ig)", "- Track Kick off: Dec 9", "- Notes: anything"].join("\n");
    const { values, unknown } = readProps(md, schema, { person });
    const by = Object.fromEntries(values.map((v) => [v.key, v]));
    expect(by.type).toMatchObject({ ok: true, choice: "Test an IG", index: ["test-an-ig"] });
    expect(by.kickoff).toMatchObject({ ok: true, date: "2026-12-09T12:00:00-05:00", index: ["2026-12-09"] });
    expect(by.leads).toMatchObject({ ok: true, people: ["u-anne", "u-bob"] });
    expect(by.size).toMatchObject({ ok: false, problem: "Not a number", text: "twelve" });
    expect(by.spec.link).toEqual({ label: "IG", url: "https://example.org/ig" });
    expect(unknown).toEqual([{ label: "Track Kick off", line: 5, suggestion: "Kickoff" }]);
  });
  test("no template: any keys, plain text (a line's own hint may type it)", () => {
    const { values, unknown } = readProps("- Room: B12\n- When: 2027-01-05 <!-- date -->", undefined, { person });
    expect(unknown).toEqual([]);
    expect(values.map((v) => [v.key, v.type, v.ok])).toEqual([["room", "text", true], ["when", "date", true]]);
  });
  test("dates outside the window and times without a zone are soft warnings", () => {
    expect(typeProp(schema[1], "2026-12-20")).toMatchObject({ ok: true, warning: true, problem: "Outside 2026-12-08 – 2026-12-18" });
    expect(typeProp(schema[1], "2026-12-09 15:00")).toMatchObject({ ok: true, warning: true, date: "2026-12-09" });
    expect(parseWhen("Dec 7, 2026, 3:00 pm CST")?.dateTime).toBe("2026-12-07T15:00:00-06:00");
    expect(parseWhen("2026-07-01 09:30 ET")?.dateTime).toBe("2026-07-01T09:30:00-04:00");
    expect(parseWhen("tomorrow")).toBeUndefined();
  });
  test("stored as extensions and read back", () => {
    const vs = readProps("- Type: Education\n- Size: 3\n- Leads: @anne", schema, { person }).values;
    const back = propsOf({ extension: vs.map(propExtension) });
    expect(back.map((v) => [v.key, v.choice ?? v.number ?? v.people])).toEqual([["type", "Education"], ["size", 3], ["leads", ["u-anne"]]]);
    expect(propExtension(vs[0]).extension.find((x: any) => x.url === "index").valueCoding).toEqual({ system: "https://stoke.exe.xyz/fhir/property/type", code: "education" });
  });
  test("did you mean, and renaming a key keeps the values", () => {
    expect(didYouMean("Kick-off", ["Type", "Kickoff"])).toBe("Kickoff");
    expect(didYouMean("Venue", ["Type", "Kickoff"])).toBeUndefined();
    expect(renamePropLabel("- Kick off: 2026-12-09\n- Type: x", "Kick off", "Kickoff")).toBe("- Kickoff: 2026-12-09\n- Type: x");
  });
});

describe("action items", () => {
  const md = "- [ ] @anne Draft the charter by 2027-01-07\n- [x] @bob Book the room\n- [ ] nobody's\n```\n- [ ] @anne in code\n```";
  test("lines naming a person; plain checkboxes stay plain", () => {
    expect(checklistItems(md, person).length).toBe(3);
    expect(actionItems(md, person).map((i) => [i.owner, i.due, i.done])).toEqual([["u-anne", "2027-01-07", false], ["u-bob", undefined, true]]);
  });
  test("ids stay stable across edits: same text, else nearly the same text by the same owner", () => {
    let n = 0;
    const first = assignIds(actionItems(md, person), [], () => `id${++n}`);
    expect(first.map((x) => x.id)).toEqual(["id1", "id2"]);
    const edited = "- [x] @bob Book the room\n- [ ] @anne Draft the new charter by 2027-01-07\n- [ ] @anne Something new";
    const second = assignIds(actionItems(edited, person), first, () => `id${++n}`);
    expect(second.map((x) => [x.id, x.done])).toEqual([["id2", true], ["id1", false], ["id3", false]]);
  });
  test("stored and read back, with the owner+state index token", () => {
    const x = { id: "a", text: "@anne Draft", owner: "u-anne", done: false };
    expect(actionsOf({ extension: [actionExtension(x)] })).toEqual([{ ...x, due: undefined }]);
    expect(actionExtension(x).extension.at(-1).valueCoding).toEqual({ system: "https://stoke.exe.xyz/fhir/Practitioner/u-anne", code: "false" });
  });
  test("ticking edits that one line only", () => {
    expect(tickInMarkdown(md, "@bob Book the room", false)).toBe(md.replace("- [x] @bob", "- [ ] @bob"));
    expect(tickInMarkdown(md, "@anne in code", true)).toBeUndefined();
  });
});

describe("stamping", () => {
  test("properties, action items, references and mentions come from the Markdown", () => {
    const c = pageComposition({ id: "p1", title: "Minutes", space: "g1", author: "u-anne", sections: markdownToSections("Hi @bob\n\n## Properties\n\n- Status: Draft\n\n## Actions\n\n- [ ] @anne Send notes by 2027-01-02\n\n![[Antitrust statement]]") });
    const s = stampPage(c, { person, links: [{ type: "transcludes", target: "Composition/at", text: "Antitrust statement" }], newId: () => "x1" });
    const urls = s.extension.map((e: any) => e.url.split("/").pop());
    expect(urls).toEqual(["page-property", "action-item", "issue-link", "page-mention", "page-mention"]);
    expect(propsOf(s)[0]).toMatchObject({ key: "status", text: "Draft" });
    expect(actionsOf(s)[0]).toMatchObject({ id: "x1", owner: "u-anne", due: "2027-01-02", done: false });
    // Re-stamping the stamped page keeps the item's id and replaces (not adds to) what was derived.
    const again = stampPage(s, { person, links: [], prev: s, newId: () => "other" });
    expect(actionsOf(again)[0].id).toBe("x1");
    expect(again.extension.filter((e: any) => e.url.endsWith("/issue-link")).length).toBe(0);
  });
});

// ---------- the resolver against a fake server ----------
const page = (id: string, title: string, space: string, md: string, extra: any = {}) => {
  const c = pageComposition({ id, title, space, author: "u-anne", sections: markdownToSections(md), ...extra });
  return stampPage({ ...c, meta: { versionId: "1", lastUpdated: "2026-12-10T00:00:00Z" } }, { person, links: [], newId: () => `${id}-item` });
};
const tracks = [
  page("t1", "SMART Imaging", "g-sia", "## Properties\n\n- Kickoff: 2027-01-05\n- Leads: @anne\n- Status: Scheduled", { fromTemplate: "Composition/tpl/_history/2" }),
  page("t2", "FHIRcast", "g-fc", "## Properties\n\n- Kickoff: 2026-12-07\n- Leads: @bob\n- Status: Proposed\n\n## Notes\n\n- [ ] @anne Chase the IG by 2026-12-20", { fromTemplate: "Composition/tpl/_history/1" }),
  page("t3", "Other", "g-sia", "Nothing"),
];
function fakeIO(log: string[]): IO {
  return {
    async get(path: string) {
      log.push(path);
      const q = new URLSearchParams(path.split("?")[1] ?? "");
      if (path.startsWith("Composition?")) {
        let xs = tracks;
        const tpl = q.get("from-template:below");
        if (tpl) xs = xs.filter((c) => (c.extension || []).some((e: any) => e.url.endsWith("/from-template") && e.valueUri.startsWith(tpl)));
        const ao = q.get("action-owner-done");
        if (ao) xs = xs.filter((c) => actionsOf(c).some((a) => ao.split(",").includes(`https://stoke.exe.xyz/fhir/Practitioner/${a.owner}|${a.done}`)));
        if (q.get("type")?.includes("wiki-template")) return { entry: [{ resource: { id: "tpl", title: "Track page", subject: { reference: "Group/g-ev" } } }] };
        return { entry: xs.map((resource) => ({ resource })) };
      }
      return { entry: [] };
    },
  };
}
const ctx: ResolveCtx = { page: { id: "ev", space: "g-ev" }, spaces: [{ id: "g-sia", key: "SIA", name: "SMART Imaging" }, { id: "g-fc", key: "FC", name: "FHIRcast" }, { id: "g-ev", key: "EV", name: "Event" }], trackers: [TR], users, me: "u-anne" };
const embed = (md: string) => embedsOf(md)[0];

describe("live lists: the resolver", () => {
  test("pages from a template, columns are page properties, one search", async () => {
    const log: string[] = [];
    const r = await resolveEmbed(embed('```pages\nfrom template "Track page"\nshow title, Leads, Kickoff\n```'), ctx, fakeIO(log));
    expect(r.error).toBeUndefined();
    expect(r.rows.map((x) => x.cells.title.text)).toEqual(["FHIRcast", "SMART Imaging"]);
    expect(r.rows.map((x) => x.cells["property:leads"].text)).toEqual(["@bob", "@anne"]); // undeclared: plain text
    expect(log.filter((l) => l.startsWith("Composition?type=")).length).toBe(2); // the template's name, then the pages
    expect(r.searches[0]).toContain("from-template:below=Composition/tpl/_history/");
    expect(resultCsv(r)).toBe("Title,Leads,Kickoff\nFHIRcast,@bob,2026-12-07\nSMART Imaging,@anne,2027-01-05\n");
  });
  test("conditions on properties, OR and ORDER BY are checked on each row", async () => {
    const r = await resolveEmbed(embed("```pages\nStatus = Scheduled OR Kickoff < 2026-12-31\nORDER BY Kickoff DESC\nshow title\n```"), ctx, fakeIO([]));
    expect(r.rows.map((x) => x.cells.title.text)).toEqual(["SMART Imaging", "FHIRcast"]);
    const n = await resolveEmbed(embed("```pages\nin this space\n```"), { ...ctx, page: { id: "x", space: "g-sia" } }, fakeIO([]));
    expect(n.searches[0]).toContain("subject=Group/g-sia");
  });
  test("recently updated: `updated` is the page's date (a ported page's last edit), sorted by the server; `limit` is the page size, not a cut; windows", async () => {
    const edited = [
      page("a", "Old", "g-sia", "x", { date: "2024-01-01T00:00:00Z" }),
      page("b", "New", "g-sia", "x", { date: new Date(Date.now() - 2 * 864e5).toISOString() }),
      page("c", "Mid", "g-sia", "x", { date: "2025-06-01T00:00:00Z" }),
    ].map((c) => ({ ...c, meta: { lastUpdated: "2026-12-12T00:00:00Z" }, attester: [{ mode: "official", time: c.date, party: { reference: "Practitioner/u-bob" } }] }));
    const log: string[] = [];
    const io: IO = { async get(path) { log.push(path); return { entry: edited.map((resource) => ({ resource })) }; } };
    const r = await resolveEmbed(embed("```pages\nin this space\nORDER BY updated DESC\nlimit 2\nshow title, updated by, updated\n```"), { ...ctx, page: { id: "x", space: "g-sia" } }, io);
    expect(r.rows.map((x) => [x.cells.title.text, x.cells["updated by"].text])).toEqual([["New", "Bob Builder"], ["Mid", "Bob Builder"], ["Old", "Bob Builder"]]);
    expect([r.total, r.truncated]).toEqual([3, false]);
    expect(log[0]).toContain("_sort=-date");
    expect(log[0]).toContain("_elements=id,title,subject,category,date,");
    const since = await resolveEmbed(embed("```pages\nupdated >= 2025-01-01\n```"), ctx, io);
    expect(since.searches[0]).toContain("date=ge2025-01-01");
    // A window: the search asks for the day 30 days ago, and each row is checked against it too.
    const day = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    const recent = await resolveEmbed(embed("```pages\nin this space AND updated > -30d\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 10\n```"), { ...ctx, page: { id: "x", space: "g-sia" } }, io);
    expect(recent.searches[0]).toContain(`date=gt${day}`);
    expect(recent.rows.map((x) => x.cells.title.text)).toEqual(["New"]);
    const bad = await resolveEmbed(embed("```pages\nupdated > lately\n```"), ctx, io);
    expect(bad.error).toContain("Not a date");
  });
  test("time windows in every unit, and on responses, forms and issues", async () => {
    const ago = (days: number) => new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
    expect(relDate("-30d")).toBe(ago(30));
    expect(relDate("-2w")).toBe(ago(14));
    expect(relDate("-1y")).toBe(ago(365));
    expect(relDate("today")).toBe(ago(0));
    expect(relDate("2026-01-31")).toBe("2026-01-31");
    const log: string[] = [];
    const io: IO = { async get(path) { log.push(path); return { entry: [] }; } };
    const f = await resolveEmbed(embed("```forms\nupdated > -7d\n```"), ctx, io);
    expect(f.searches[0]).toContain(`_lastUpdated=gt${ago(7)}`);
    expect(compileQuery("created > -7d", { me: "u", userByName: () => undefined, issueIdByKey: () => undefined, trackers: [], spaceIdByKey: () => undefined }).query).toContain(`authored-on=gt${ago(7)}`);
  });
  test("actions: owner and done narrow together; rows are items with their page", async () => {
    const r = await resolveEmbed(embed("```actions\nowner = me AND done = false\n```"), ctx, fakeIO([]));
    expect(r.searches[0]).toContain("action-owner-done=https://stoke.exe.xyz/fhir/Practitioner/u-anne|false");
    expect(r.rows.map((x) => [x.cells.item.text, x.cells.owner.text, x.cells.due.text, x.cells.page.text])).toEqual([["Chase the IG", "Anne Example", "2026-12-20", "FHIRcast"]]);
  });
  test("mistakes come back as errors and notes, never thrown", async () => {
    expect((await resolveEmbed(embed("```forms\ncolour = red\n```"), ctx, fakeIO([]))).error).toMatch(/Unknown field “colour”/);
    expect((await resolveEmbed(embed("```pages\nunder this page AND space = NOPE\n```"), ctx, fakeIO([]))).error).toBe("No space “NOPE”");
    expect((await resolveEmbed(embed("```issues\nshow key, colour\n```"), ctx, { get: async () => ({ entry: [] }) })).notes[0]).toMatch(/Unknown column “colour”/);
  });
  test("a whole page: lists and transclusions resolved together", async () => {
    const io: IO = { async get(p) { if (p.startsWith("Composition?title:exact")) return { entry: [{ resource: page("at", "Antitrust statement", "g-ev", "## Scope\n\nBe nice.") }] }; return fakeIO([]).get(p); } };
    const out = await renderBlocks('```pages\nfrom template "Track page"\n```\n\n![[Antitrust statement#Scope]]\n\n![[Nowhere]]', { id: "ev", subject: { reference: "Group/g-ev" } }, ctx, io);
    expect(out.embeds[0].result.rows.length).toBe(2);
    expect(out.transclusions.map((t) => t.markdown ?? t.missing)).toEqual(["Be nice.", "No page “Nowhere”"]);
  });
  test("a title with a comma is escaped for FHIR (\\,) and the backslash percent-encoded (servers refuse a raw one in a URL)", async () => {
    const asked: string[] = [];
    const io: IO = { async get(p) { asked.push(p); return { entry: [] }; } };
    await renderBlocks("![[Care Planning, and Coordination#Scope]]", { id: "ev", subject: { reference: "Group/g-ev" } }, ctx, io);
    const q = asked.find((p) => p.startsWith("Composition?title:exact="))!;
    expect(q).toContain("Care%20Planning%5C,%20and%20Coordination");
    expect(q).not.toContain("\\");
  });
});

// ---------- count columns ----------
describe("live lists: count columns", () => {
  const qrs = [
    { resourceType: "QuestionnaireResponse", id: "r1", questionnaire: "https://x/Questionnaire/sia-participation|1", subject: { reference: "Group/g-sia" }, author: { reference: "Practitioner/u-anne" }, status: "completed" },
    { resourceType: "QuestionnaireResponse", id: "r2", questionnaire: "https://x/Questionnaire/sia-participation|1", subject: { reference: "Group/g-sia" }, author: { reference: "Practitioner/u-bob" }, status: "completed" },
    { resourceType: "QuestionnaireResponse", id: "r3", questionnaire: "https://x/Questionnaire/fc-participation|1", subject: { reference: "Group/g-fc" }, author: { reference: "Practitioner/u-bob" }, status: "completed" },
  ];
  const forms = [
    { resourceType: "Questionnaire", id: "sia-participation", url: "https://x/Questionnaire/sia-participation", title: "SMART Imaging: participation", status: "active", version: "1" },
    { resourceType: "Questionnaire", id: "fc-participation", url: "https://x/Questionnaire/fc-participation", title: "FHIRcast: participation", status: "active", version: "1" },
    { resourceType: "Questionnaire", id: "survey", url: "https://x/Questionnaire/survey", title: "Survey", status: "active", version: "1" },
  ];
  const tasks = [["SIA-1", "SIA", "todo"], ["SIA-2", "SIA", "done"], ["FC-1", "FC", "todo"], ["PCT-1", "PCT", "todo"]].map(([key, space, col], n) => ({ resourceType: "Task", id: `t${n}`, identifier: [{ system: "x", value: key }], extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tr-sia" } }, { url: EXT.issueSpace, valueReference: { reference: `Group/g-${space.toLowerCase()}` } }], owner: { reference: "Practitioner/u-anne" }, businessStatus: { coding: [{ system: CS_STATE, code: col }] } }));
  const linker = page("lk", "Notes", "g-sia", "Notes");
  const io = (log: string[]): IO => ({
    async get(path: string) {
      log.push(path);
      const q = new URLSearchParams(path.split("?")[1] ?? "");
      if (path.startsWith("QuestionnaireResponse?")) {
        let xs = qrs;
        if (q.get("subject")) xs = xs.filter((r) => q.get("subject")!.split(",").includes(r.subject.reference));
        if (q.get("questionnaire")) xs = xs.filter((r) => q.get("questionnaire")!.split(",").includes(r.questionnaire.split("|")[0]));
        return { entry: xs.map((resource) => ({ resource })) };
      }
      if (path.startsWith("Questionnaire?")) return { entry: forms.map((resource) => ({ resource })) };
      if (path.startsWith("Task?")) {
        const g = q.get("space")?.split(",") ?? [];
        return { entry: tasks.filter((t) => !g.length || g.includes(t.extension[1].valueReference.reference)).map((resource) => ({ resource })) };
      }
      if (path.startsWith("Composition?") && q.get("link-target")) {
        const want = q.get("link-target")!.split(",");
        const linked = { ...linker, extension: [...(linker.extension || []), ...want.map((t) => ({ url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-link", extension: [{ url: "type", valueCode: "links to" }, { url: "target", valueReference: { reference: t } }] }))] };
        return { entry: [{ resource: linked }] };
      }
      return fakeIO([]).get(path);
    },
  });
  test("response titles and links use only the exact form version", async () => {
    const resolved = await resolveEmbed(embed("```responses\nauthor = anne\nshow form\n```"), ctx, {
      async get(path) {
        const records = path.startsWith("QuestionnaireResponse?") ? [qrs[0], {...qrs[2], author:qrs[0].author}] :
          [{...forms[0], id:"new", title:"New title", version:"2"}, forms[0], {...forms[1], version:"2"}];
        return { entry: records.map(resource => ({ resource })) };
      },
    });
    expect(resolved.error).toBeUndefined();
    expect(resolved.rows.map(r => r.cells.form.text).sort()).toEqual([forms[0].title, forms[1].url].sort());
  });
  test("a count over many rows is split into searches of 25 rows' values with bounded concurrency; the counts are the same", async () => {
    const many = Array.from({ length: 60 }, (_, n) => ({ resourceType: "Questionnaire", id: `f${n}`, url: `https://x/Questionnaire/f${n}`, title: `Form ${String(n).padStart(2, "0")}`, status: "active", version: "1" }));
    const answers = many.flatMap((f, n) => Array.from({ length: n % 3 }, (_, k) => ({ resourceType: "QuestionnaireResponse", id: `a${n}-${k}`, questionnaire: `${f.url}|1`, author: { reference: "Practitioner/u-anne" }, status: "completed" })));
    const asked: string[] = [];
    let inflight = 0, peak = 0;
    const io2: IO = {
      async get(path: string) {
        asked.push(path);
        inflight++;
        peak = Math.max(peak, inflight);
        await new Promise((r) => setTimeout(r, 2));
        try {
          const q = new URLSearchParams(path.split("?")[1] ?? "");
          if (path.startsWith("Questionnaire?")) return { entry: many.map((resource) => ({ resource })) };
          if (path.startsWith("QuestionnaireResponse?")) {
            const want = (q.get("questionnaire") ?? "").split(",").filter(Boolean);
            return { entry: answers.filter((r) => !want.length || want.includes(r.questionnaire.split("|")[0])).map((resource) => ({ resource })) };
          }
          return { entry: [] };
        } finally {
          inflight--;
        }
      },
    };
    const r = await resolveEmbed(embed("```forms\nshow title, count(responses where form = row) as Answers\n```"), ctx, io2);
    expect(r.error).toBeUndefined();
    expect(asked.filter((p) => p.startsWith("QuestionnaireResponse?")).length).toBe(3); // 60 rows: 25 + 25 + 10
    expect(peak).toBeLessThanOrEqual(4);
    const byTitle = new Map(r.rows.map((x) => [x.cells.title.text, x.cells["count:1"].text]));
    expect(many.every((f, n) => byTitle.get(f.title) === String(n % 3))).toBe(true);
  });
  test("responses grouped by page use a single search even with a shared space", async () => {
    const paths:string[] = [];
    const base = io(paths);
    const r = await resolveEmbed(embed('```pages\nfrom template "Track page"\nshow title, count(responses where page = row) as Sign-ups\n```'),ctx,{
      async get(path:string) {
        if (path.startsWith("QuestionnaireResponse?")) {
          paths.push(path);
          return {entry:qrs.map((qr,i)=>({resource:{...qr,subject:{reference:i===1?"Composition/t2":"Composition/t1"}}}))};
        }
        const bundle = await base.get(path);
        if (path.startsWith("Composition?")) return {...bundle,entry:bundle.entry?.map((e:any)=>({resource:{...e.resource,subject:{reference:"Group/shared"}}}))};
        return bundle;
      }
    });
    expect(r.notes).toEqual([]);
    expect(r.rows.map(row=>row.cells["count:1"].text).sort()).toEqual(["1","2"]);
    expect(paths.filter(p=>p.startsWith("QuestionnaireResponse?"))).toHaveLength(1);
    expect(paths.join(" ")).toContain("subject=Composition/t");
  });
  test("sign-ups per track: one search for the whole list, grouped by row; sortable; in CSV", async () => {
    const log: string[] = [];
    const r = await resolveEmbed(embed('```pages\nfrom template "Track page"\nORDER BY Sign-ups DESC\nshow title, count(responses where space = row.space) as Sign-ups\n```'), ctx, io(log));
    expect(r.error).toBeUndefined();
    expect(r.notes).toEqual([]);
    expect(r.columns.map((c) => c.label)).toEqual(["Title", "Sign-ups"]);
    expect(r.rows.map((x) => [x.cells.title.text, x.cells["count:1"].text])).toEqual([["SMART Imaging", "2"], ["FHIRcast", "1"]]);
    const counts = log.filter((l) => l.startsWith("QuestionnaireResponse?"));
    expect(counts.length).toBe(1);
    expect(counts[0]).toContain("subject=Group/g-");
    expect(counts[0]).toContain("_elements=questionnaire,subject,author,status,authored");
    expect(r.searches.length).toBe(2);
    expect(resultCsv(r)).toBe("Title,Sign-ups\nSMART Imaging,2\nFHIRcast,1\n");
  });
  test("issues per space with a condition; commas inside the count; a default label", async () => {
    const log: string[] = [];
    const r = await resolveEmbed(embed('```pages\nfrom template "Track page"\nshow title, count(issues where space = row.space AND status in (Done, "In Review"))\n```'), ctx, io(log));
    expect(r.error).toBeUndefined();
    expect(r.notes).toEqual([]);
    expect(r.columns.map((c) => c.label)).toEqual(["Title", "Issues"]);
    expect(Object.fromEntries(r.rows.map((x) => [x.cells.title.text, x.cells["count:1"].text]))).toEqual({ "SMART Imaging": "2", FHIRcast: "1" });
    const t = log.filter((l) => l.startsWith("Task?"));
    expect(t.length).toBe(1);
    expect(decodeURIComponent(t[0])).toMatch(/space=(Group\/g-fc,Group\/g-sia|Group\/g-sia,Group\/g-fc)/);
    expect(t[0]).toContain("_elements=extension,owner,requester");
  });
  test("pages that link to each row; responses per form", async () => {
    const r = await resolveEmbed(embed('```pages\nfrom template "Track page"\nshow title, count(pages where links = row) as Linked from\n```'), ctx, io([]));
    expect(r.notes).toEqual([]);
    expect(r.rows.map((x) => x.cells["count:1"].text)).toEqual(["1", "1"]);
    const f = await resolveEmbed(embed("```forms\nshow title, count(responses where form = row) as Responses\n```"), ctx, io([]));
    expect(f.error).toBeUndefined();
    expect(f.notes).toEqual([]);
    expect(Object.fromEntries(f.rows.map((x) => [x.cells.title.text, x.cells["count:1"].text]))).toEqual({ "SMART Imaging: participation": "2", "FHIRcast: participation": "1", Survey: "0" });
  });
  test("mistakes are notes on the column, the list still shows", async () => {
    const r = await resolveEmbed(embed('```pages\nfrom template "Track page"\nshow title, count(comments where about = row), count(responses where author = row.space), count(responses where space = row.colour)\n```'), ctx, io([]));
    expect(r.rows.length).toBe(2);
    expect(r.notes[0]).toMatch(/comments are not a list kind/);
    expect(r.notes[1]).toMatch(/author takes a person, and row.space is a space/);
    expect(r.notes[2]).toMatch(/space takes a space, and row.colour is a person/);
    expect(r.rows[0].cells["count:1"].text).toBe("—");
  });
});

test("table actions keep cell and line boundaries through ticking and assignment", () => {
  const row = "| Plan \\| work | ☐ @bob Read by 2027-01-01<br>☑ @anne Review | ☐ Local |";
  const md = "| Topic | Actions | Other |\n| --- | --- | --- |\n" + row;
  const tasks = actionItems(md,h=>h);
  expect(tasks.map(t=>[t.done,t.owner,t.due])).toEqual([[false,"bob","2027-01-01"],[true,"anne",undefined]]);
  expect(tickInMarkdown(md,tasks[1].text,false)).toBe(md.replace("☑","☐"));
  expect(tickInMarkdown(md+"\n"+row,tasks[0].text,true)).toBeUndefined();
  expect(actionItems("## Attendance\n"+md,h=>h)).toEqual([]);
  expect(actionItems("```\n"+md+"\n```",h=>h)).toEqual([]);
});

describe("following a named issue search", () => {
  test("resolves the view for the reader and combines local clauses and columns", async () => {
    const { viewResource } = await import("../views");
    const raw = { ...viewResource("Assigned", "assignee = currentUser() ORDER BY updated DESC", ["key", "summary"]),
      id: "my-view", meta: { versionId: "3" }, author: { reference: "Practitioner/u-anne" } };
    const log: string[] = [];
    const io = { get: async (path: string) => path === "Basic/my-view" ? raw : fakeIO(log).get(path) };
    const block = embed("```issues\nfollow Basic/my-view\ndone = false\nORDER BY key\n```");
    const result = await resolveEmbed(block, { ...ctx, me: "u-bob" }, io);
    expect(result.error).toBeUndefined();
    expect(result.followed?.query).toBe("assignee = currentUser() AND done = false ORDER BY key ASC");
    expect(result.columns.map(c => c.id)).toEqual(["key", "summary"]);
    expect(log.join()).toContain("u-bob");
    expect(log.join()).not.toContain("u-anne");
  });
  test("invalid or missing references cannot become unfiltered lists", async () => {
    for (const name of ["..", "a/b", "unknown", "x?query", "a\nfollow Basic/b"]) {
      const log: string[] = [];
      const r = await resolveEmbed(embed("```issues\nfollow Basic/" + name + "\n```"), ctx, fakeIO(log));
      expect(r.error).toBeTruthy();
      expect(log).toEqual(name === "unknown" ? ["Basic/unknown"] : []);
    }
  });
});

test("action reports include roots and descendants, exact labels, and only the requested state",async()=>{
 const make=(id:string,labels:string)=>page(id,id,"g-ev","- [ ] @anne Follow up\n- [x] @anne Closed\n\n## Properties\n\n- Labels: "+labels);
 const rows=[make("a","meeting, weekly"),make("b","weekly-other"),make("c","alpha_beta"),make("d","alpha-beta"),make("outside","weekly")];
 const io:IO={async get(path){
   const q=new URLSearchParams(path.split("?")[1]);
   const parent=q.get("parent-page");
   const items=q.get("_elements")==="id" ?
     (parent===null?["a"]:parent==="Composition/a"?["b","d"]:parent==="Composition/b,Composition/d"?["c"]:[]).map(id=>({id})):rows;
   return {resourceType:"Bundle",entry:items.map(resource=>({resource}))};
 }};
 const one=await resolveEmbed(embed('```actions\npageid = "a"\ndone = false\n```'),ctx,io);
 expect(one.searches[0]).toContain("_id=a");
 expect(one.rows.map(r=>r.ref)).toEqual(["Composition/a"]);
 const query=embed('```actions\nbranch = "a"\nlabel in ("weekly", "ALPHA_BETA")\ndone = false\n```');
 const result=await resolveEmbed(query,ctx,io);
 expect(result.error).toBeUndefined();
 expect(result.searches[0]).toContain("_id=a,b,d,c");
 expect(result.rows.map(r=>r.ref)).toEqual(["Composition/a","Composition/c"]);
 const missing=await resolveEmbed(query,ctx,{get:async()=>({resourceType:"Bundle"})});
 expect(missing.error).toContain("missing or archived");
 const partial=await resolveEmbed(query,ctx,{get:async()=>({resourceType:"Bundle",link:[{relation:"next"}]})});
 expect(partial.error).toContain("whole branch");
});

test("editable table marks coexist with older checkboxes and literal examples", () => {
  const md = "| Topic | Follow-up |\n| --- | --- |\n| Q1 | [ ] @bob Act<br>[X] @anne Check<br>☑ @alex Done |";
  expect(actionItems(md,h=>h).map(t=>[t.done,t.owner])).toEqual([[false,"bob"],[true,"anne"],[true,"alex"]]);
  expect(tickInMarkdown(md,"@anne Check",false)).toBe(md.replace("[X]","[ ]"));
  expect(tickInMarkdown(md,"@bob Act",true)).toBe(md.replace("[ ]","[x]"));
  const literal = "````markdown\n```json\n{}\n```\n## Example {aside}\n" + md + "\n````";
  expect(actionItems(literal,h=>h)).toEqual([]);
  expect(splitAsides(literal).aside).toBe("");
  expect(markdownToSections(literal)).toHaveLength(1);
});

describe("R3 audit regressions (H5, H6, H7, H8)", () => {
  test("H5: pageStamper preserves existing resolved link-target IDs on prev after target rename", async () => {
    const { pageStamper } = await import("./stamp");
    const { pageLinksStored } = await import("./model");
    const { EXT } = await import("../model");
    const read = async (path: string) => {
      // Simulate a new unrelated page now titled "Plan" (the original Plan was renamed to Roadmap)
      if (path.startsWith("Composition?title:exact=")) {
        return { entry: [{ resource: { resourceType: "Composition", id: "new-plan", title: "Plan", subject: { reference: "Group/g-ev" } } }] };
      }
      return { entry: [] };
    };
    const stamp = pageStamper(read, async () => () => undefined);
    const prev = stampPage(page("b", "Page B", "g-ev", "See [[Plan]] for details."), {
      person: () => undefined,
      links: [{ type: "links to", target: "Composition/orig-plan", text: "Plan" }],
    });
    const next = page("b", "Page B", "g-ev", "See [[Plan]] for updated details.");
    const stamped = await stamp(next, prev);
    const links = pageLinksStored(stamped, EXT.link);
    expect(links).toEqual([{ type: "links to", target: "Composition/orig-plan", text: "Plan" }]);
  });

  test("H6: resolveValue and titleParam escape commas in page, template, and form titles", async () => {
    const asked: string[] = [];
    const io: IO = {
      async get(path) {
        asked.push(path);
        return { entry: [] };
      },
    };
    await resolveEmbed(embed('```pages\nunder "Foo, Bar"\n```'), ctx, io);
    await resolveEmbed(embed('```pages\nfrom template "Alpha, Beta"\n```'), ctx, io);
    await resolveEmbed(embed('```responses\nform = "Form, One"\n```'), ctx, io);
    await resolveEmbed(embed('```pages\ntitle = "Hello, World"\n```'), ctx, io);
    expect(asked.some((p) => p.includes("title:exact=Foo%5C,%20Bar"))).toBe(true);
    expect(asked.some((p) => p.includes("title:exact=Alpha%5C,%20Beta"))).toBe(true);
    expect(asked.some((p) => p.includes("title:exact=Form%5C,%20One"))).toBe(true);
    expect(asked.some((p) => p.includes("title:exact=Hello%5C,%20World"))).toBe(true);
  });

  test("H7: text ~ inside OR or NOT returns an error instead of matching every page", async () => {
    const r = await resolveEmbed(embed('```pages\ntext ~ "budget" OR space = EV\n```'), ctx, fakeIO([]));
    expect(r.error).toContain("text ~");
    expect(r.rows).toEqual([]);
  });

  test("H8: renderBlocks bounds concurrent embed searches", async () => {
    let inflight = 0, peak = 0;
    const io: IO = {
      async get() {
        inflight++;
        peak = Math.max(peak, inflight);
        await new Promise((r) => setTimeout(r, 5));
        inflight--;
        return { entry: [] };
      },
    };
    const md = Array.from({ length: 10 }, () => "```pages\nspace = EV\n```").join("\n\n");
    const out = await renderBlocks(md, { id: "ev", subject: { reference: "Group/g-ev" } }, ctx, io);
    expect(out.embeds).toHaveLength(10);
    expect(peak).toBeLessThanOrEqual(3);
  });
});
