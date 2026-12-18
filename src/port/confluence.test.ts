import { describe, expect, test } from "bun:test";
import { recoverFieldTable, convertStorage, templateProperties, labelsToProperties, pageGrade, cleanKey, votesFromView, shortcutsFromExport, type ConvertContext } from "./confluence";
import { markdownToSections } from "../wiki/model";
import { propLines } from "../blocks/properties";
import { embedsOf, transclusionsOf, pageLinksOf, mentionsOf } from "../blocks/model";
import { actionItems } from "../blocks/checklist";

const imported = new Map([["Antitrust statement", "Antitrust statement"], ["FHIR-I Minutes 2026-12-01", "FHIR-I Minutes 2026-12-01"], ["Track A", "Track A"]]);
const ctx: ConvertContext = {
  pageId: "1", spaceKey: "FHIRI", title: "This page",
  page: (r) => imported.get(r.title),
  pageById: (id) => (id === "510233884" ? "FHIR-I Minutes 2026-12-01" : undefined),
  user: (u) => (u.userKey === "k-josh" ? { handle: "jmandel", name: "Josh Mandel" } : u.userKey === "k-anne" ? { name: "Anne Example" } : undefined),
  attachment: (a) => (a.filename === "pic.png" ? { url: "/fhir/Binary/cf-att-9", image: true } : a.filename === "deck.pdf" ? { url: "https://confluence.hl7.org/download/attachments/1/deck.pdf" } : a.filename === "PSS.png" ? { url: "/fhir/Binary/cf-att-10", image: true } : undefined),
  attachments: () => [{ filename: "deck.pdf", url: "https://confluence.hl7.org/download/attachments/1/deck.pdf", size: 3_600_000 }],
  space: (k) => (k === "FHIRI" || k === "FMG" ? k : undefined),
  jira: (k) => (k === "FHIR-1" ? { summary: "Fix it", status: "Applied" } : undefined),
};
const md = (x: string, c: ConvertContext = ctx) => convertStorage(x, c).markdown.trim();
const notes = (x: string, c: ConvertContext = ctx) => convertStorage(x, c).notes;
const macro = (name: string, params: Record<string, string> = {}, body = "", kind: "rich" | "plain" = "rich") =>
  `<ac:structured-macro ac:name="${name}" ac:schema-version="1">${Object.entries(params).map(([k, v]) => `<ac:parameter ac:name="${k}">${v}</ac:parameter>`).join("")}${body ? (kind === "rich" ? `<ac:rich-text-body>${body}</ac:rich-text-body>` : `<ac:plain-text-body><![CDATA[${body}]]></ac:plain-text-body>`) : ""}</ac:structured-macro>`;

describe("text and structure", () => {
  test("headings: the shallowest level becomes ## (Stoke sections)", () => {
    const out = md("<h1>Agenda</h1><p>a</p><h2>Item</h2><p>b</p><h1>Notes</h1>");
    expect(out).toBe("## Agenda\n\na\n\n### Item\n\nb\n\n## Notes");
    expect(markdownToSections(out).map((s) => s.title)).toEqual(["Agenda", "Notes"]);
  });
  test("nested headings count towards the outline, but table cell headings do not", () => {
    const out = md("<div><h3>Agenda</h3><h4>Item</h4></div>" +
      "<table><tr><th><h1>Label</h1></th><td><div><h2>Value</h2></div></td></tr></table>");
    expect(out).toStartWith("## Agenda\n\n### Item");
    expect(out).toContain("**Label**");
    expect(out).toContain("**Value**");
  });
  test("a rare top level (one h1 after many h2) is a peer of the next; headings keep link labels only", () => {
    expect(md("<h2>A</h2><h2>B</h2><h2>C</h2><h1>Action Items</h1>")).toBe("## A\n\n## B\n\n## C\n\n## Action Items");
    expect(md(`<h2>${macro("jira", { key: "FHIR-9" })} <strong>x</strong></h2>`)).toBe("## FHIR-9 **x**");
    expect(md('<h2><ac:image><ri:attachment ri:filename="pic.png" /></ac:image> Logo</h2>')).toBe("## ![pic](/fhir/Binary/cf-att-9) Logo");
  });
  test("HTML entities, nbsp and inline formatting", () => {
    expect(md("<p>It&rsquo;s&nbsp;<strong>bold </strong>and <em>it</em> <s>gone</s> <code>a|b</code> x<sup>2</sup></p>"))
      .toBe("It’s **bold** and *it* ~~gone~~ `a|b` x<sup>2</sup>");
  });
  test("Markdown characters in text are escaped, line starts too", () => {
    expect(md("<p>a*b* [x] snake_case _y_ &lt;div&gt;</p><p># not a heading</p><p>1. not a list</p>"))
      .toBe("a\\*b\\* \\[x\\] snake_case \\_y\\_ &lt;div>\n\n\\# not a heading\n\n1\\. not a list");
  });
  test("line breaks stay line breaks; hr; blockquote", () => {
    expect(md("<p>one<br />two</p><hr /><blockquote><p>q</p></blockquote>")).toBe("one\ntwo\n\n---\n\n> q");
  });
  test("nested lists, ordered lists, paragraphs in items", () => {
    expect(md("<ul><li>a<ul><li>b</li></ul></li><li><p>c</p><p>d</p></li></ul><ol><li>x</li><li>y</li></ol>"))
      .toBe("- a\n  - b\n- c\n\n  d\n\n1. x\n2. y");
  });
  test("code: macro with language, pre, noformat", () => {
    expect(md(macro("code", { language: "json" }, '{"a": "```"}', "plain"))).toBe('````json\n{"a": "```"}\n````');
    expect(md("<pre>x &lt; y</pre>")).toBe("```\nx < y\n```");
    expect(md(macro("noformat", {}, "plain text", "plain"))).toBe("```\nplain text\n```");
  });
  test("emoticons and dates", () => {
    expect(md('<p><ac:emoticon ac:name="tick" /> done <time datetime="2026-12-12" /></p>')).toBe("✅ done 2026-12-12");
  });
});

describe("links", () => {
  test("a link to an imported page becomes [[Title]]; to a page not imported, a Confluence link", () => {
    expect(md('<p><ac:link><ri:page ri:content-title="Antitrust statement" /></ac:link></p>')).toBe("[[Antitrust statement]]");
    const out = convertStorage('<p><ac:link><ri:page ri:content-title="Elsewhere" ri:space-key="TSC" /><ac:plain-text-link-body><![CDATA[see this]]></ac:plain-text-link-body></ac:link></p>', ctx);
    expect(out.markdown.trim()).toBe("[see this](https://confluence.hl7.org/display/TSC/Elsewhere)");
    expect(out.notes).toContainEqual({ what: "link:page-not-imported", grade: "approximate", detail: "Elsewhere" });
  });
  test("a different link label is noted (Stoke links show the title)", () => {
    const out = convertStorage('<p><ac:link><ri:page ri:content-title="Track A" /><ac:link-body>the <b>track</b></ac:link-body></ac:link></p>', ctx);
    expect(out.markdown.trim()).toBe("[[Track A]]");
    expect(out.notes.map((n) => n.what)).toContain("link:label");
  });
  test("Confluence URLs to imported pages are rewritten; other URLs stay", () => {
    expect(md('<p><a href="https://confluence.hl7.org/spaces/FHIRI/pages/510233884/FHIR+Infrastructure+Minutes">x</a> <a href="https://example.org/a b">ex</a> <a href="https://hl7.org">https://hl7.org</a></p>'))
      .toBe("[[FHIR-I Minutes 2026-12-01]] [ex](https://example.org/a%20b) https://hl7.org");
  });
  test("mentions: a resolvable user is @handle, others their name", () => {
    const out = convertStorage('<p><ac:link><ri:user ri:userkey="k-josh" /></ac:link> and <ac:link><ri:user ri:userkey="k-anne" /></ac:link></p>', ctx);
    expect(out.markdown.trim()).toBe("@jmandel and Anne Example");
    expect(mentionsOf(out.markdown)).toEqual(["jmandel"]);
    expect(out.notes.map((n) => n.what)).toEqual(["mention", "mention:unresolved"]);
  });
  test("attachments: images become Binary images, files links", () => {
    expect(md('<p><ac:image ac:width="300"><ri:attachment ri:filename="pic.png" /></ac:image></p>')).toBe("![pic](/fhir/Binary/cf-att-9)");
    expect(md('<p><ac:link><ri:attachment ri:filename="deck.pdf" /></ac:link></p>')).toBe("[deck.pdf](https://confluence.hl7.org/download/attachments/1/deck.pdf)");
    expect(notes('<p><ac:image><ri:attachment ri:filename="gone.png" /></ac:image></p>')).toContainEqual({ what: "image:missing", grade: "lossy", detail: "gone.png" });
  });
});

describe("tables", () => {
  test("a span around a query inside nested agenda bullets keeps its live list", () => {
    const text = md(`<ul><li>Agenda<ul><li><span>Discuss ${macro("jira", { jqlQuery: "project = FHIR" })}</span></li></ul></li></ul>`,
      { ...ctx, jql: () => ({ query: "tracker = FHIR", show: ["key"], dropped: [] }) });
    expect(text).toContain("Discuss");
    expect(embedsOf(text).map(e => e.query)).toEqual(["tracker = FHIR"]);
  });
  test("live lists survive inline and nested table cells in reading order", () => {
    const jira = (key:string) => macro("jira", { jqlQuery: key });
    const text = md(`<table><tr><th>Topic</th><th>Items</th></tr><tr><td>Review</td>
      <td><p>Before ${jira("UP")} after</p><table><tr><td>${jira("FHIR")}</td></tr></table></td></tr></table>
      <table><tr><td>${jira("PSS")}</td></tr></table>`,
      { ...ctx, jql: key => ({ query: "tracker = " + key, show: ["key"], dropped: [] }) });
    expect(embedsOf(text).map(e => e.query)).toEqual(["tracker = UP", "tracker = FHIR", "tracker = PSS"]);
    expect(text.match(/See list \d below/g)).toEqual(["See list 1 below", "See list 2 below", "See list 1 below"]);
    expect(text.split("\n").filter(line => line.startsWith("|")).join("")).not.toContain("tracker =");
  });
  test("child tables and assigned checklists stay usable in reading order", () => {
    const task = '<ac:task-list><ac:task><ac:task-status>complete</ac:task-status><ac:task-body><ac:link><ri:user ri:userkey="k-josh" /></ac:link> send notes <time datetime="2027-01-07" /></ac:task-body></ac:task></ac:task-list>';
    const grid = (body: string) => `<table><tr><th>Topic</th><th>Notes</th></tr><tr><td>Review</td><td>${body}</td></tr></table>`;
    const text = md(grid(grid(grid("a|b") + task)) + grid("<ul><li>" + task + "</li></ul>"));
    expect(text).toContain("| Review | See table 1 below |");
    expect(text).toContain("See table 2 below<br>[x] @jmandel send notes by 2027-01-07");
    expect(text).toContain("| Review | a\\|b |");
    expect(text.match(/\*\*Table \d — Review · Notes\*\*/g)).toHaveLength(2);
    const items = actionItems(text, h => h === "jmandel" ? "gh-jmandel" : undefined);
    expect(items).toHaveLength(2);
    for (const item of items) expect(item).toMatchObject({owner:"gh-jmandel",done:true,due:"2027-01-07"});
  });
  test("a table with a header row is a pipe table", () => {
    expect(md("<table><tbody><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>x|y</td></tr></tbody></table>"))
      .toBe("| A | B |\n| --- | --- |\n| 1 | x\\|y |");
  });
  test("merged cells are expanded (content in the first cell) and noted", () => {
    const out = convertStorage('<table><tr><th colspan="2">Wide</th></tr><tr><td rowspan="2">tall</td><td>1</td></tr><tr><td>2</td></tr></table>', ctx);
    expect(out.markdown.trim()).toBe("| Wide |   |\n| --- | --- |\n| tall | 1 |\n|   | 2 |");
    expect(out.notes.map((n) => n.what)).toContain("table:merged-cells");
  });
  test("block content in a cell is flattened onto one line", () => {
    expect(md("<table><tr><th>H</th></tr><tr><td><p>a</p><ul><li>b</li><li>c</li></ul></td></tr></table>"))
      .toBe("| H |\n| --- |\n| a<br>• b<br>• c |");
  });
  test("no header row: the first row is shown as the header (noted)", () => {
    expect(notes("<table><tr><td>a</td></tr><tr><td>b</td></tr></table>").map((n) => n.what)).toContain("table:no-header-row");
  });
});

describe("macros", () => {
  test("details -> ## Properties lines (keys cleaned); complex rows stay in the page", () => {
    const x = macro("details", {}, "<table><tbody><tr><th>Track Lead Email(s) </th><td><p>a@b.org</p></td></tr><tr><th>Status</th><td>" + macro("status-handy", { Status: "Approved" }) + "</td></tr><tr><th>Lead</th><td><ac:link><ri:user ri:userkey=\"k-josh\" /></ac:link></td></tr><tr><th>Scenarios</th><td><table><tr><td>x</td></tr></table></td></tr></tbody></table>");
    const out = convertStorage(x, ctx);
    expect(out.properties).toEqual([{ key: "Track Lead Email(s)", value: "a@b.org" }, { key: "Status", value: "**Approved**" }, { key: "Lead", value: "@jmandel" }]);
    expect(out.markdown).toContain("Scenarios");
    expect(out.notes.find((n) => n.what === "macro:details")?.grade).toBe("approximate");
  });
  test("details in a template: empty values become hinted keys", () => {
    const out = convertStorage(macro("details", {}, "<table><tr><th>Owner</th><td><ac:placeholder>Who owns it</ac:placeholder></td></tr></table>"), { ...ctx, template: true });
    expect(out.properties).toEqual([{ key: "Owner", value: "<!-- Who owns it -->" }]);
  });
  test("detailssummary -> a pages list with the headings as columns", () => {
    const out = md(macro("detailssummary", { headings: "Short Description, Type, Track Lead(s)", cql: 'label = &quot;connectathon&quot; and space = currentSpace() and parent = currentContent()' }));
    expect(out).toBe('```pages\nLabels ~ "connectathon"\nin this space\nunder this page\nshow title, Short Description, Type, Track Lead(s)\n```');
    const e = embedsOf(out)[0];
    expect(e.kind).toBe("pages");
  });
  test("jira: one key is a link with the snapshot; a JQL table is a link to the search", () => {
    expect(md(`<p>${macro("jira", { server: "Jira", key: "FHIR-1" })} and ${macro("jira", { key: "FHIR-2" })}</p>`))
      .toBe("[FHIR-1](https://jira.hl7.org/browse/FHIR-1) Fix it (Applied) and [FHIR-2](https://jira.hl7.org/browse/FHIR-2)");
    const q = convertStorage(macro("jira", { jqlQuery: "issuetype = PSS", maximumIssues: "1000" }), ctx);
    expect(q.markdown).toContain("https://jira.hl7.org/issues/?jql=issuetype%20%3D%20PSS");
    expect(q.notes[0]).toMatchObject({ what: "macro:jira-query", grade: "lossy" });
  });
  test("jira, mirrored: a key is a bare live reference; JQL becomes an issues list, or a link with the reason", () => {
    const mirrored: ConvertContext = {
      ...ctx, issueKey: (k) => k.startsWith("FHIR-"),
      jql: (q, cols) => (q.startsWith("project = FHIR") ? { query: "tracker = FHIR AND status = Triaged", order: "ORDER BY key", show: cols ? cols.split(",") : ["key", "summary", "status"], dropped: q.includes("cf[") ? ["ORDER BY cf[11402]"] : [] } : { error: "filter 23033: a saved Jira filter" }),
    };
    expect(md(`<p>${macro("jira", { key: "FHIR-9" })} - done</p>`, mirrored)).toBe("FHIR-9 - done");
    expect(notes(`<p>${macro("jira", { key: "FHIR-9" })}</p>`, mirrored)[0]).toMatchObject({ what: "macro:jira", grade: "exact" });
    expect(md(macro("jira", { jqlQuery: "project = FHIR AND status = Triaged", columns: "key,summary" }), mirrored)).toBe("```issues\ntracker = FHIR AND status = Triaged\nORDER BY key\nshow key, summary\n```");
    expect(notes(macro("jira", { jqlQuery: "project = FHIR ORDER BY cf[11402]" }), mirrored)[0]).toMatchObject({ what: "macro:jira-query", grade: "approximate" });
    // A list inside a list item goes right after the list (live lists are top-level blocks).
    expect(md(`<ul><li>Block vote ${macro("jira", { jqlQuery: "project = FHIR AND status = Triaged" })}</li><li>next</li></ul>`, mirrored))
      .toBe("- Block vote\n- next\n\n```issues\ntracker = FHIR AND status = Triaged\nORDER BY key\nshow key, summary, status\n```");
    const f = convertStorage(macro("jira", { jqlQuery: "filter=23033" }), mirrored);
    expect(f.markdown).toContain("*(not translated: filter 23033: a saved Jira filter)*");
    expect(f.notes[0]).toMatchObject({ what: "macro:jira-query", grade: "lossy" });
  });
  test("children, pagetree, contentbylabel -> pages lists", () => {
    expect(md(macro("children", { sort: "title" }))).toBe("```pages\nunder this page\nORDER BY title\nshow title\n```");
    expect(md(macro("contentbylabel", { labels: "meeting-notes", spaces: "@self" }))).toBe('```pages\nin this space\nLabels ~ "meeting-notes"\nORDER BY updated DESC\nshow title, updated\n```');
    expect(md(macro("pagetree", { root: "@self" }))).toBe("```pages\nunder this page\nshow title\n```");
  });
  test("include / excerpt-include -> ![[…]]", () => {
    const inc = (n: string, t: string) => `<ac:structured-macro ac:name="${n}"><ac:parameter ac:name=""><ac:link><ri:page ri:content-title="${t}" /></ac:link></ac:parameter></ac:structured-macro>`;
    const out = md(inc("include", "Antitrust statement") + inc("excerpt-include", "Track A"));
    expect(out).toBe("![[Antitrust statement]]\n\n![[Track A]]");
    expect(transclusionsOf(out).map((t) => t.ref)).toEqual(["Antitrust statement", "Track A"]);
    expect(notes(inc("include", "Nowhere")).find((n) => n.what === "macro:include")).toMatchObject({ what: "macro:include", grade: "lossy" });
  });
  test("info / tip / note / warning -> callouts; a panel is its title and content, never a quote", () => {
    expect(md(macro("info", { title: "Heads up" }, "<p>Read this</p>"))).toBe("> [!NOTE]\n> **Heads up**\n>\n> Read this");
    expect(md(macro("note", {}, "<p>careful</p>"))).toBe("> [!WARNING]\n>\n> careful");
    expect(md(macro("warning", {}, "<p>danger</p>"))).toBe("> [!CAUTION]\n>\n> danger");
    expect(md(macro("panel", { title: "Box" }, "<p>in a box</p>"))).toBe("**Box**\n\nin a box");
    expect(md(macro("panel", {}, "<p>untitled</p>"))).toBe("untitled");
    // Nested panels (the FHIR-I home's "Links included in Core Spec"): no quote bars at any depth.
    const nested = md(macro("panel", { title: "FHIR Core Specification" }, macro("panel", { title: "Links included in Core Spec" }, macro("panel", {}, "<p>deep</p>"))));
    expect(nested).toBe("**FHIR Core Specification**\n\n**Links included in Core Spec**\n\ndeep");
    expect(nested).not.toMatch(/^>/m);
    // A live list in a panel follows it (a list inside a quote would be a code block).
    expect(md(macro("panel", { title: "Recent" }, `<p>${macro("recently-updated", { max: "5" })}</p>`))).toBe("**Recent**\n\n```pages\nin this space AND updated > -30d\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 5\n```");
    expect(md(macro("info", {}, macro("children")))).toBe("```pages\nunder this page\nshow title\n```");
  });
  test("toc dropped (automatic outline); expand shown open", () => {
    expect(md(macro("toc") + "<p>x</p>")).toBe("x");
    expect(md(macro("expand", { title: "More" }, "<p>hidden</p>"))).toBe("**More**\n\nhidden");
  });
  const section = (type: string, ...cells: string[]) => `<ac:layout-section ac:type="${type}">${cells.map((c) => `<ac:layout-cell>${c}</ac:layout-cell>`).join("")}</ac:layout-section>`;
  test("layouts -> the wider column stays, the other becomes {aside} sections after the rest of the page", () => {
    const two = `<ac:layout>${section("single", "<h1>Top</h1>")}${section("two_equal", "<p>left</p>", "<h1>Side</h1><p>right</p>")}${section("single", "<p>after</p>")}${section("two_equal", "<p><br /></p>", "<p><br /></p>")}</ac:layout>`;
    const out = md(two);
    expect(out).toBe("## Top\n\nleft\n\nafter\n\n## Side {aside}\n\nright");
    expect(notes(two).find((n) => n.what === "layout:columns")).toMatchObject({ grade: "exact" });
    const secs = markdownToSections(out);
    expect(secs.map((x) => [x.title, x.display])).toEqual([["Top", undefined], ["Side", "aside"]]);
    // The wide cell stays: the right of a left sidebar. A column without a heading gets its bold line, a panel's title, or "More".
    expect(md(`<ac:layout>${section("two_left_sidebar", "<p><strong>Links</strong></p><p>nav</p>", "<p>body</p>")}</ac:layout>`)).toBe("body\n\n## Links {aside}\n\nnav");
    expect(md(`<ac:layout>${section("two_right_sidebar", "<p>body</p>", macro("panel", { title: "Meetings" }, "<p>Mondays</p>"))}</ac:layout>`)).toBe("body\n\n## Meetings {aside}\n\nMondays");
    expect(md(`<ac:layout>${section("two_right_sidebar", "<p>body</p>", "<p>side</p>")}</ac:layout>`)).toBe("body\n\n## More {aside}\n\nside");
    // A panel holding only a live list: its title names the section.
    expect(md(`<ac:layout>${section("two_right_sidebar", "<p>body</p>", macro("panel", { title: "Recent" }, `<p>${macro("recently-updated", { max: "3" })}</p>`))}</ac:layout>`)).toBe("body\n\n## Recent {aside}\n\n```pages\nin this space AND updated > -30d\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 3\n```");
    // Three columns: the first stays, the others go aside (approximate).
    const three = `<ac:layout>${section("three_with_sidebars", "<p>a</p>", "<h2>B</h2><p>b</p>", "<p>c</p>")}</ac:layout>`;
    expect(md(three)).toBe("a\n\n## B {aside}\n\nb\n\n## More {aside}\n\nc");
    expect(notes(three).find((n) => n.what === "layout:columns")).toMatchObject({ grade: "approximate" });
    // Decoration (equal columns of buttons, links or panels) and an empty side column stay linear.
    const buttons = `<ac:layout>${section("three_equal", `<p>${macro("auibutton", { title: "A", url: "https://a.example" })}</p>`, `<p><a href="https://b.example">B</a></p>`, macro("panel", { title: "C" }, "<p>c</p>"))}</ac:layout>`;
    expect(md(buttons)).not.toContain("{aside}");
    expect(notes(buttons).some((n) => n.what === "layout:decorative")).toBe(true);
    expect(md(`<ac:layout>${section("two_equal", "<p>only</p>", "<p><br /></p>")}</ac:layout>`)).toBe("only");
  });
  test("section/column macros -> the same; the widest column stays; nested layouts and table cells stay in order", () => {
    const cols = macro("section", {}, macro("column", { width: "30%" }, "<h1>Narrow</h1><p>n</p>") + macro("column", { width: "70%" }, "<p>wide</p>"));
    expect(md(cols)).toBe("wide\n\n## Narrow {aside}\n\nn");
    const inner = macro("section", {}, macro("column", {}, "<p>x</p>") + macro("column", {}, "<p>y</p>"));
    expect(md(`<ac:layout>${section("two_equal", inner, "<p>side</p>")}</ac:layout>`)).toBe("x\n\ny\n\n## More {aside}\n\nside");
    expect(md(`<table><tbody><tr><th>h</th></tr><tr><td>${inner}</td></tr></tbody></table>`)).toBe("| h |\n| --- |\n| x<br>y |");
  });
  test("recently-updated -> a pages list of the last 30 days, newest first, with who and when, max as the page size", () => {
    const out = md(`<p>${macro("recently-updated", { types: "page, comment", max: "10", hideHeading: "true" })}</p>`);
    expect(out).toBe("```pages\nin this space AND updated > -30d\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 10\n```");
    expect(embedsOf(out)[0]).toMatchObject({ kind: "pages", query: "in this space AND updated > -30d", limit: 10, order: "ORDER BY updated DESC", show: ["title", "updated by", "updated"] });
    expect(notes(macro("recently-updated", { types: "page, comment" }))[0]).toMatchObject({ grade: "approximate" });
    expect(md(macro("recently-updated", {}))).toBe("```pages\nin this space AND updated > -30d\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 10\n```");
    expect(md(macro("recently-updated", { spaces: "FMG", labels: "minutes", max: "5" }))).toBe("```pages\nspace = FMG AND updated > -30d\nLabels ~ \"minutes\"\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 5\n```");
  });
  test("profile macros -> mentions (the renderer shows avatar and name); deeper headings keep their links", () => {
    const p = (k: string, after = "") => `<p>${macro("profile", {}, "").replace("</ac:structured-macro>", `<ac:parameter ac:name="user"><ri:user ri:userkey="${k}" /></ac:parameter></ac:structured-macro>`)}${after}</p>`;
    expect(md(`<h1>Co-Chairs</h1>${p("k-josh")}${p("k-josh", " (interim)")}<h2><a href="https://example.org/l">Sign up</a></h2>`)).toBe("## Co-Chairs\n\n@jmandel\n\n@jmandel (interim)\n\n### [Sign up](https://example.org/l)");
  });
  test("task lists -> action items when they name a person", () => {
    const x = '<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body><ac:link><ri:user ri:userkey="k-josh" /></ac:link> send the notes <time datetime="2027-01-07" /></ac:task-body></ac:task><ac:task><ac:task-id>2</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>book room</ac:task-body></ac:task></ac:task-list>';
    const out = md(x);
    expect(out).toBe("- [ ] @jmandel send the notes by 2027-01-07\n- [x] book room");
    const items = actionItems(out, (h) => (h === "jmandel" ? "gh-jmandel" : undefined));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ owner: "gh-jmandel", due: "2027-01-07", done: false });
  });
  test("status lozenges -> bold text; html / iframe dropped; view-file -> link", () => {
    expect(md(`<p>${macro("status", { colour: "Green", title: "DONE" })}</p>`)).toBe("**DONE**");
    expect(notes(macro("html", {}, "<b>x</b>", "plain"))[0]).toMatchObject({ what: "macro:html", grade: "dropped" });
    expect(notes(macro("html-bobswift", {}, "<style>td{}</style>", "plain"))[0]).toMatchObject({ grade: "approximate" });
    expect(md(`<p><ac:structured-macro ac:name="view-file"><ac:parameter ac:name="name"><ri:attachment ri:filename="deck.pdf" /></ac:parameter></ac:structured-macro></p>`))
      .toBe("Attachment: [deck.pdf](https://confluence.hl7.org/download/attachments/1/deck.pdf)");
  });
  test("vote keeps its title and options (results live in the plugin)", () => {
    const out = convertStorage(macro("vote", { title: "FMG Reappointments" }, "abstain \naffirmative \nnegative", "plain"), ctx);
    expect(out.markdown.trim()).toBe("**Vote: FMG Reappointments** (options: abstain · affirmative · negative)");
    expect(out.notes[0].grade).toBe("lossy");
  });
  test("draw.io -> its preview image when there is one", () => {
    expect(md(macro("drawio", { diagramName: "PSS" }))).toBe("![PSS](/fhir/Binary/cf-att-10)");
    expect(notes(macro("drawio", { diagramName: "Nope" }))[0]).toMatchObject({ grade: "lossy" });
  });
  test("attachments macro lists the page's files", () => {
    expect(md(macro("attachments"))).toBe("- [deck.pdf](https://confluence.hl7.org/download/attachments/1/deck.pdf) (3.6 MB)");
  });
  test("form plugins are dropped with a note, not shown as their field definitions", () => {
    const out = convertStorage(macro("confiform", { formName: "intake" }, macro("confiform-field-definition", { fieldName: "summary" }) + "<p>staff fields</p>"), ctx);
    expect(out.markdown.trim()).toBe('*(Form "intake" was not ported: it needs a Stoke form.)*');
    expect(out.notes[0]).toMatchObject({ what: "macro:confiform", grade: "dropped" });
  });
  test("buttons next to each other stay apart", () => {
    expect(md(`<p>${macro("auibutton", { title: "A", url: "https://a.org" })}${macro("auibutton", { title: "B", url: "https://b.org" })}</p>`)).toBe("[A](https://a.org) [B](https://b.org)");
  });
  test("unknown macro: contents kept and graded lossy", () => {
    const out = convertStorage(macro("mystery", {}, "<p>inside</p>"), ctx);
    expect(out.markdown.trim()).toBe("inside");
    expect(out.notes[0]).toMatchObject({ what: "macro:mystery", grade: "lossy" });
  });
  test("templates: placeholders become hints", () => {
    expect(md("<p><ac:placeholder>Describe the track</ac:placeholder></p>", { ...ctx, template: true })).toBe("<!-- Describe the track -->");
    expect(md("<p><ac:placeholder>Describe the track</ac:placeholder></p>")).toBe("");
  });
  test("ADF panels and decisions", () => {
    expect(md('<ac:adf-extension><ac:adf-node type="panel"><ac:adf-attribute key="panel-type">note</ac:adf-attribute><ac:adf-content><p>x</p></ac:adf-content></ac:adf-node><ac:adf-fallback><p>x</p></ac:adf-fallback></ac:adf-extension>'))
      .toBe("> [!IMPORTANT]\n>\n> x");
  });
});

describe("votes", () => {
  const view = `<h2><span class="survey-vote-title-anchor">FMG Reappointments</span></h2><table class="voteTable"><thead><tr><th>Choices</th></tr></thead><tbody>
    <tr><td>abstain</td><td class="voteColumn"><span class="survey-vote-choice castvote" alt="FMG Reappointments" title="abstain"></span></td><td class="resultColumn"><div class="resultsbar-text"> 1 Vote , 9% </div></td><td><i> lloyd </i></td><td></td></tr>
    <tr><td>affirmative</td><td class="voteColumn"><span class="castvote" alt="FMG Reappointments"></span></td><td><div class="resultsbar-text"> 10 Votes , 90% </div></td><td><i> david.pyke , chris </i><a href="mailto:x@y.org">mail</a></td><td>ok by me</td></tr>
    </tbody></table>`;
  test("results are read from the rendered vote table (no emails)", () => {
    const r = votesFromView(view).get("FMG Reappointments")!;
    expect(r).toEqual({ total: 11, choices: [{ choice: "abstain", votes: 1, voters: ["lloyd"] }, { choice: "affirmative", votes: 10, voters: ["david.pyke", "chris"] }], comments: ["ok by me"] });
  });
  test("a vote in a table cell (e-vote pages) is one line per choice", () => {
    const res = votesFromView(view);
    const out = md(`<table><tr><th>Item</th><th>Vote</th></tr><tr><td>x</td><td>${macro("vote", { title: "FMG Reappointments" }, "abstain", "plain")}</td></tr></table>`, { ...ctx, vote: (t) => res.get(t) });
    expect(out.split("\n")[2]).toBe("| x | **Vote: FMG Reappointments** (11 votes when ported)<br>abstain: 1 (lloyd)<br>affirmative: 10 (david.pyke, chris)<br>Comment: ok by me |");
  });
  test("code in a cell is inline code", () => {
    expect(md("<table><tr><th>K</th></tr><tr><td><pre>TBD</pre></td></tr></table>")).toBe("| K |\n| --- |\n| `TBD` |");
  });
  test("a vote with results becomes a results table", () => {
    const res = votesFromView(view);
    const out = convertStorage(macro("vote", { title: "FMG Reappointments" }, "abstain\naffirmative", "plain"), { ...ctx, vote: (t) => res.get(t) });
    expect(out.markdown.trim()).toBe("**Vote: FMG Reappointments** (11 votes, results when ported)\n\n| Choice | Votes | Voters |\n| --- | --- | --- |\n| abstain | 1 | lloyd |\n| affirmative | 10 | david.pyke, chris |\n\n- ok by me");
    expect(out.notes[0]).toMatchObject({ what: "macro:vote", grade: "approximate" });
  });
});

describe("page level", () => {
  test("properties from details are valid Stoke property lines", () => {
    const out = convertStorage(macro("details", {}, "<table><tr><th>Key: with colon &lt;and lt</th><td>v</td></tr><tr><th>key</th><td>dup</td></tr><tr><th>Key</th><td>dup2</td></tr></table>"), ctx);
    const lines = out.properties.map((p) => `- ${p.key}: ${p.value}`).join("\n");
    expect(propLines(lines).map((l) => l.label)).toEqual(["Key with colon and lt", "key", "Key (2)"]);
  });
  test("cleanKey", () => { expect(cleanKey(" Track Kick off Call: ")).toBe("Track Kick off Call"); });
  test("state labels become a Status property; two states are flagged", () => {
    expect(labelsToProperties(["fhir-ig-proposal-approved", "fhir"])).toEqual({ properties: [{ key: "Status", value: "Approved" }], rest: ["fhir"], conflicts: [] });
    expect(labelsToProperties(["fhir-ig-proposal-approved", "fhir-ig-proposal-pending"]).conflicts).toEqual(["Status: Approved + Pending"]);
  });
  test("page grade is the worst note", () => {
    expect(pageGrade([])).toBe("exact");
    expect(pageGrade([{ what: "a", grade: "approximate" }, { what: "b", grade: "lossy" }])).toBe("lossy");
  });
  test("pageLinksOf finds the converted links", () => {
    expect(pageLinksOf(md('<p><ac:link><ri:page ri:content-title="Track A" /></ac:link></p>')).map((l) => l.page)).toEqual(["Track A"]);
  });
});

describe("space shortcuts", () => {
  const ctxS = { page: (id: string, title?: string) => (id === "42" || title === "WGM Agenda" ? "/pages/cf-42" : undefined), space: (k: string) => (k === "FHIR" ? "FHIR" : undefined) };
  test("pinned pages, spaces and external links, in position order; hidden links and web items left out", () => {
    const answer = { "/rest/ia/1.0/link?spaceKey=FHIRI": [
      { id: 3, title: "HL7", url: "https://www.hl7.org", position: 1, type: "EXTERNAL_LINK" },
      { id: 1, title: "FHIR Infrastructure WGM Agenda", url: "/display/FHIRI/WGM+Agenda", position: 0, type: "PINNED_PAGE", resourceId: 42 },
      { id: 4, title: "FHIR-I on Wiki", url: "/display/FHIR", position: 2, type: "EXTERNAL_LINK" },
      { id: 5, title: "Old", url: "https://old.example", position: 3, hidden: true },
      { id: 6, title: "Pages", url: "/collector/pages.action?key=FHIRI", position: 4, type: "WEB_ITEM", webItemKey: "spacebar-pages" },
      { id: 7, title: "Meeting notes", url: "/display/FHIRI/Meeting+notes", position: 5, type: "PINNED_PAGE", resourceId: 99 },
    ], "/rest/ia/1.0/space?spaceKey=FHIRI": { error: "HTTP 404" } };
    expect(shortcutsFromExport(answer, ctxS)).toEqual([
      { title: "FHIR Infrastructure WGM Agenda", url: "/pages/cf-42" },
      { title: "HL7", url: "https://www.hl7.org" },
      { title: "FHIR-I on Wiki", url: "/s/FHIR" },
      { title: "Meeting notes", url: "https://confluence.hl7.org/display/FHIRI/Meeting+notes" },
    ]);
  });
  test("the sidebar context's quickLinks when the link listing failed; nothing when neither has links", () => {
    expect(shortcutsFromExport({ a: { error: "x" }, b: { quickLinks: [{ title: "Zulip", url: "https://chat.fhir.org" }] } }, ctxS)).toEqual([{ title: "Zulip", url: "https://chat.fhir.org" }]);
    expect(shortcutsFromExport({ a: { error: "x" } }, ctxS)).toEqual([]);
  });
});

test("recover only matching grid text from a sanitized field, without attributes or task metadata", () => {
  const body = '<table><tr><th>A</th><th>B</th></tr><tr><td><a href="private-target">Entry</a></td><td><ac:task-list><ac:task><ac:task-id>hidden</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Check</ac:task-body></ac:task></ac:task-list></td></tr></table>';
  expect(recoverFieldTable("Intro\nA B\nEntry Check",body)).toEqual({intro:"Intro",table:"| A | B |\n| --- | --- |\n| Entry | [x] Check |"});
  expect(recoverFieldTable("Intro\nA B\n[redacted] Check",body)).toBeUndefined();
});

describe("task report scope", () => {
  const report = (p: Record<string,string>) => md(macro("tasks-report-macro",p),{...ctx,pagePath:r=>"id" in r&&r.id!=="999"?"/pages/cf-"+r.id:undefined});
  test("default incomplete, multiple locations, exact labels and page size",()=>{
    const text=report({spaces:"FHIRI,FMG",pages:"34,56",labels:"notes, weekly",pageSize:"10"});
    expect(text).toContain('(space IN ("FHIRI", "FMG") OR branch IN ("cf-34", "cf-56"))');
    expect(text).toContain('label IN ("notes", "weekly")');
    expect(text).toContain('done = false');
    expect(embedsOf(text)[0].limit).toBe(10);
    expect(report({status:"complete",reverseSort:"true",sortBy:"page title"})).toContain("done = true\nORDER BY page DESC");
  });
  test("never silently broaden when a selector cannot be represented",()=>{
    const invalid:Record<string,string>[]=[{pages:"999"},{spaces:"outside"},{labels:"fhir-ig-proposal-pending"},{createddateFrom:"01-09-2019"},{assignees:"unmapped"},{other:"unsupported"}];
    for(const params of invalid){
      const text=report(params);
      expect(text).toContain("Action report unavailable");
      expect(embedsOf(text)).toEqual([]);
    }
  });
});

describe("template creation",()=>{
  const local={...ctx,templateIds:new Set(["22","92930070","67272751"])};
  const shortcut=macro("create-from-template",{templateId:"22",buttonLabel:"Prepare minutes",title:"@currentDate @spaceKey"});
  test("offer a local creation link in context without duplicating an identical target",()=>{
    const text=md(shortcut+"<p>Directory</p>"+shortcut,local);
    expect(text).toBe("[Prepare minutes](/pages/new?space=FHIRI&parent=cf-1&template=cf-tpl-22&title=%40currentDate+%40spaceKey)\n\nDirectory");
  });
  test("a blueprint, missing template, unknown destination or macro on a template never invents a child",()=>{
    for(const c of [ctx,{...local,template:true},{...local,spaceKey:"ELSEWHERE"}]){
      expect(md(shortcut,c)).toBe("");
      expect(notes(shortcut,c)[0].grade).toBe("lossy");
    }
    for(const params of [{blueprintModuleCompleteKey:"decisions-blueprint"},{templateId:"22",parentId:"5"}] as Record<string,string>[])
      expect(md(macro("create-from-template",params),local)).toBe("");
  });
  test("do not offer the app's two existing shortcuts a second time",()=>{
    for(const [pageId,templateId] of [["66928708","67272751"],["498537691","92930070"]]){
      const source=macro("create-from-template",{templateId});
      const page={...local,pageId,spaceKey:"FHIR",space:()=> "FHIR"};
      expect(md(source,page)).toBe("");
      expect(notes(source,page)[0].grade).toBe("exact");
    }
  });
  test("bring global labels into a supplied template alongside existing fields",()=>{
    const properties=[{key:"Labels",value:"existing"},{key:"Status",value:"Draft"}];
    expect(templateProperties(properties,["existing","another","approved"].map(name=>({prefix:"global",name})).concat({prefix:"personal",name:"private"}))).toEqual([{key:"Labels",value:"existing, another"},properties[1]]);
    expect(properties[0].value).toBe("existing");
    expect(templateProperties([],["fhir-ig-proposal-pending","fhir-ig-proposal"].map(name=>({prefix:"global",name})))).toEqual([{key:"Status",value:"Pending"},{key:"Labels",value:"fhir-ig-proposal"}]);
  });
});

test("import literal checkbox cells as hand-editable Markdown", () => {
  const out = md("<table><tr><th>Present</th><th>Notes</th></tr><tr><td>☑</td><td>☐ Next<br/>☑ Done<br/>[X] Ready</td></tr></table><p>Symbol ☑ here</p>");
  expect(out).toContain("| [x] | [ ] Next<br>[x] Done<br>[x] Ready |");
  expect(out).toContain("Symbol ☑ here");
});

test("shortcutsFromExport tolerates malformed percent-escapes without throwing URIError", () => {
  const links = shortcutsFromExport(
    [
      { title: "Bad Page", url: "/display/FHIR/100%+Complete%ZZ", position: 1 },
      { title: "Bad Space", url: "/display/BAD%E0%A4%A/overview", position: 2 },
    ],
    {
      page: (_id, title) => (title === "100% Complete%ZZ" ? "/s/FHIR/p/100" : undefined),
      space: (key) => (key === "BAD%E0%A4%A" ? "BAD" : undefined),
    },
  );
  expect(links).toEqual([
    { title: "Bad Page", url: "/s/FHIR/p/100" },
    { title: "Bad Space", url: "/s/BAD" },
  ]);
});
