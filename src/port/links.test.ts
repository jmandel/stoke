import { describe, expect, test } from "bun:test";
import { LinkTally, confluenceTarget, jiraTarget, rewriteMarkdownLinks, tinyIdToPageId, type LinkResolver } from "./links";
import { serverResolver, type ServerLinks, type ServerPage } from "./serverLinks";
import { jiraToMarkdown } from "./jira";
import { convertStorage } from "./confluence";

describe("parsing Confluence and Jira URLs", () => {
  test("tiny links decode to page ids", () => {
    expect(tinyIdToPageId("14kSG")).toBe("403868119");
    expect(tinyIdToPageId("DAH9Aw")).toBe("66912524");
    expect(tinyIdToPageId("RQINEg")).toBe("302842437");
  });
  test("every page URL form", () => {
    expect(confluenceTarget("https://confluence.hl7.org/display/FHIRI/FHIR+Infrastructure+Home")).toEqual({ space: "FHIRI", title: "FHIR Infrastructure Home" });
    expect(confluenceTarget("https://confluence.hl7.org/display/FHIR/Call%20Minutes#CallMinutes-Agenda")).toEqual({ space: "FHIR", title: "Call Minutes", anchor: "CallMinutes-Agenda" });
    expect(confluenceTarget("https://confluence.hl7.org/pages/viewpage.action?pageId=66912524")).toEqual({ id: "66912524" });
    expect(confluenceTarget("http://confluence.hl7.org/pages/viewpage.action?spaceKey=FHIR&title=Some+Page")).toEqual({ space: "FHIR", title: "Some Page" });
    expect(confluenceTarget("https://confluence.hl7.org/spaces/FHIRI/pages/66912524/Some+Slug")).toEqual({ id: "66912524" });
    expect(confluenceTarget("https://confluence.hl7.org/x/DAH9Aw")).toEqual({ id: "66912524" });
    expect(confluenceTarget("/display/FHIRI/Home", true)).toEqual({ space: "FHIRI", title: "Home" });
    expect(confluenceTarget("https://confluence.hl7.org/download/attachments/1/a.pdf")).toBeUndefined();
    expect(confluenceTarget("https://wiki.hl7.org/FHIR")).toBeUndefined();
  });
  test("Jira issues, searches and filters", () => {
    expect(jiraTarget("https://jira.hl7.org/browse/FHIR-123")).toEqual({ key: "FHIR-123" });
    expect(jiraTarget("https://jira.hl7.org/projects/FHIR/issues/FHIR-9?filter=allopenissues")).toEqual({ key: "FHIR-9" });
    expect(jiraTarget("https://jira.hl7.org/issues/?jql=project%20%3D%20FHIR")).toEqual({ jql: "project = FHIR" });
    expect(jiraTarget("https://jira.hl7.org/secure/IssueNavigator.jspa?jqlQuery=project+%3D+UP")).toEqual({ jql: "project = UP" });
    expect(jiraTarget("https://jira.hl7.org/issues/?filter=23033")).toEqual({ filter: "23033" });
  });
});

const page = (id: string, title: string, group: string, sections: string[] = []): ServerPage => ({ id, title, group, sections });
const pages = [page("cf-1", "Home", "cf-fhiri", ["Agenda Items"]), page("cf-2", "Minutes", "cf-fhiri"), page("cf-3", "Minutes", "cf-fmg"), page("cf-4", "Elsewhere", "cf-fmg")];
const server: ServerLinks = {
  pages: new Map(pages.map((p) => [p.id, p])),
  byTitle: pages.reduce((m, p) => m.set(p.title.toLowerCase(), [...(m.get(p.title.toLowerCase()) ?? []), p]), new Map<string, ServerPage[]>()),
  groupOf: new Map([["FHIRI", "cf-fhiri"], ["FMG", "cf-fmg"]]), mirrored: new Set(["FHIR-123"]), trackers: [], people: new Set(),
};

describe("rewriting", () => {
  const r: LinkResolver = { ...serverResolver(server), jql: (q) => (q === "project = FHIR" ? "tracker = FHIR" : undefined) };
  test("ported pages become [[Title]] (a section when the anchor matches), else a plain link when the title is taken twice", () => {
    expect(rewriteMarkdownLinks("See [home](https://confluence.hl7.org/display/FHIRI/Home#Home-AgendaItems).", r)).toBe("See [[Home#Agenda Items]].");
    expect(rewriteMarkdownLinks("<https://confluence.hl7.org/pages/viewpage.action?pageId=4>", r)).toBe("[[Elsewhere]]");
    expect(rewriteMarkdownLinks("[the minutes](https://confluence.hl7.org/display/FMG/Minutes)", r)).toBe("[the minutes](/pages/cf-3)");
    // Written in the page's own space, the title reaches the page there.
    expect(rewriteMarkdownLinks("[m](https://confluence.hl7.org/display/FMG/Minutes)", serverResolver(server, "cf-fmg"))).toBe("[[Minutes]]");
  });
  test("pages not here, attachments, other sites and code stay as written", () => {
    const md = "[x](https://confluence.hl7.org/display/FHIRI/Not+Ported) https://confluence.hl7.org/download/attachments/1/a.pdf [w](https://wiki.hl7.org/FHIR) `https://confluence.hl7.org/x/DAH9Aw`\n\n```\nhttps://jira.hl7.org/browse/FHIR-123\n```";
    expect(rewriteMarkdownLinks(md, r)).toBe(md.replace("[w](https://wiki.hl7.org/FHIR)", "w *(defunct wiki)*"));
    const local = {...r, legacyWiki: () => "/pages/cf-123"};
    expect(rewriteMarkdownLinks("[w](https://wiki.hl7.org/FHIR)", local)).toBe("[w](/pages/cf-123)");
    const gone = rewriteMarkdownLinks("https://wiki.hl7.org/FHIR", r);
    expect(gone).toContain("defunct wiki");
    expect(rewriteMarkdownLinks(gone, r)).toBe(gone);
  });
  test("mirrored issues become chips; translated JQL a Stoke search; others stay; counts", () => {
    const t = new LinkTally();
    const out = rewriteMarkdownLinks("https://jira.hl7.org/browse/FHIR-123 and [this one](https://jira.hl7.org/browse/FHIR-123), [all](https://jira.hl7.org/issues/?jql=project%20%3D%20FHIR), https://jira.hl7.org/browse/PSS-1 ![i](https://confluence.hl7.org/x/DAH9Aw)", r, t.hear("t"));
    expect(out).toBe("FHIR-123 and this one (FHIR-123), [all](/issues?q=tracker%20%3D%20FHIR), https://jira.hl7.org/browse/PSS-1 ![i](https://confluence.hl7.org/x/DAH9Aw)");
    expect([t.page, t.issue, t.search, t.external.get("jira.hl7.org")]).toEqual([0, 2, 1, 1]);
    expect(t.unresolved[0]).toMatchObject({ href: "https://jira.hl7.org/browse/PSS-1", why: "PSS-1 not mirrored" });
    expect(rewriteMarkdownLinks(out, r)).toBe(out); // idempotent
    // Jira's [url|other url]: the label's own URL is rewritten in the same pass, so a second pass changes nothing.
    const twice = rewriteMarkdownLinks("[https://jira.hl7.org/browse/FHIR-123](https://jira.hl7.org/browse/FHIR-9)", { ...r, issue: () => true });
    expect(twice).toBe("FHIR-123 (FHIR-9)");
    expect(rewriteMarkdownLinks(twice, { ...r, issue: () => true })).toBe(twice);
  });
  test("the Jira mirror's text and the converter use the same rules", () => {
    expect(jiraToMarkdown("See [the home|https://confluence.hl7.org/display/FHIRI/Home] and [https://jira.hl7.org/browse/FHIR-123]", { links: r })).toBe("See [[Home]] and FHIR-123");
    const ctx = { spaceKey: "FHIRI", issueKey: (k: string) => k === "FHIR-123", pageById: (id: string) => (id === "66912524" ? "Tiny Target" : undefined), pagePath: (ref: any) => (ref.title === "Minutes" ? "/pages/cf-3" : undefined) };
    expect(convertStorage('<p>Tracking: https://confluence.hl7.org/x/DAH9Aw and https://jira.hl7.org/browse/FHIR-123.</p>', ctx).markdown.trim()).toBe("Tracking: [[Tiny Target]] and FHIR-123.");
    expect(convertStorage(`<p><ac:structured-macro ac:name="auibutton"><ac:parameter ac:name="title">Go</ac:parameter><ac:parameter ac:name="url"><a href="https://confluence.hl7.org/x/DAH9Aw">x</a></ac:parameter></ac:structured-macro></p>`, ctx).markdown.trim()).toBe("[[Tiny Target]]");
    expect(convertStorage('<p><a href="https://confluence.hl7.org/x/DAH9Aw">t</a> <a href="https://jira.hl7.org/browse/FHIR-123">https://jira.hl7.org/browse/FHIR-123</a> <a href="/display/FMG/Minutes">FMG minutes</a></p>', ctx).markdown.trim()).toBe("[[Tiny Target]] FHIR-123 [FMG minutes](/pages/cf-3)");
  });
});

test("migrated and defunct references in storage and indented Jira prose respect code",()=>{
  const url="https://wiki.hl7.org/index.php?title=Test_Article";
  const legacyWiki=(s:string)=>s===url?"/pages/cf-12":undefined;
  const links:LinkResolver={legacyWiki, page:()=>undefined, issue:()=>false};
  const page=convertStorage(`<p><a href="${url}">The article</a> and ${url}</p><p><a href="https://wiki.hl7.org/Unknown">Missing</a></p>`,{legacyWiki});
  expect(page.markdown.match(/\/pages\/cf-12/g)).toHaveLength(2);
  expect(page.markdown).toContain("Missing *(defunct wiki)*");
  const jira=jiraToMarkdown(`A link\n\n    [article|${url}]\n\n{code}\n${url}\n{code}`,{links});
  expect(jira).toContain("\n[article](/pages/cf-12)");
  expect(jira).toContain("\n"+url+"\n");
});

test("GForge FHIR numbers retain their issue keys only for mirrored targets", () => {
  const href="http://gforge.hl7.org/gf/project/fhir/tracker/?action=TrackerItemEdit&tracker_id=677&tracker_item_id=8848";
  const md="[Task 8848]("+href+")";
  const r={page:()=>undefined, issue:(key:string)=>key==="FHIR-8848"};
  expect(rewriteMarkdownLinks(md,r)).toContain("FHIR-8848");
  expect(rewriteMarkdownLinks(md,{...r,issue:()=>false})).toBe(md);
  expect(jiraTarget(href.replace("/fhir/","/tsc/"))).toBeUndefined();
  expect(jiraTarget(href.replace("tracker_item_id","tracker_query_id"))).toBeUndefined();
});
