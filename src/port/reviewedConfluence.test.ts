import { expect, test } from "bun:test";
import { actionsOf } from "../blocks/checklist";
import { EXT_MENTION } from "../blocks/model";
import { markdownToSections, pageComposition } from "../wiki/model";
import { convertStorage } from "./confluence";
import { reviewedJql, reviewedMentions } from "./reviewedConfluence";

test("only reviewed Confluence mentions can assign a task, even next to a literal copy of the same ID", () => {
  function importPage() {
    const mentions = reviewedMentions();
    const id = "p-alex";
    const result = convertStorage('<p><ri:user ri:userkey="source"/></p>', {
      user: ref => ref.userKey === "source" ? { name: "Alex", handle: mentions.handle(id) } : undefined,
    });
    const input = "- [ ] Ask @Alex\n- [ ] Email @p-alex\n- [ ] Call " + result.markdown.trim();
    const markdown = mentions.markdown("cf-1", input);
    expect(markdown).toBe("- [ ] Ask @Alex\n- [ ] Email @p-alex\n- [ ] Call @p-alex");
    const page = pageComposition({
      id: "cf-1", title: "Notes", space: "wiki", date: "2026-12-01",
      sections: markdownToSections(markdown),
    });
    const options = { links: [], newId: (item: { text: string }) => item.text };
    const stamped = mentions.stamp(page, options);
    expect(stamped.section).toEqual(page.section);
    expect(actionsOf(stamped)).toEqual([
      { id: "Call @p-alex", text: "Call @p-alex", owner: id, done: false },
    ]);
    expect(stamped.extension.filter((e: any) => e.url === EXT_MENTION)).toEqual([
      { url: EXT_MENTION, valueReference: { reference: "Practitioner/p-alex" } },
    ]);
    expect(mentions.stamp(page, options)).toEqual(stamped);
    const literal = mentions.stamp({ ...page, id: "cf-2" }, options);
    expect(actionsOf(literal)).toEqual([]);
    expect(literal.extension?.some((e: any) => e.url === EXT_MENTION)).toBeFalsy();
    return stamped;
  }
  expect(importPage()).toEqual(importPage());
});

test("a failed Jira review in Confluence JQL aborts the import even in a saved filter", () => {
  const ctx = { trackers: [], filter: () => "assignee = old" };
  const fail = () => { throw Error("Unreviewed Jira mention"); };
  expect(() => reviewedJql("assignee = old", ctx, fail)).toThrow("Unreviewed Jira mention");
  expect(() => reviewedJql("filter = 123", ctx, fail)).toThrow("Unreviewed Jira mention");
  expect(reviewedJql("assignee = old", ctx, () => "p-alex")).toMatchObject({ query: "assignee = p-alex" });
  expect(reviewedJql("unsupported = x", ctx, fail)).toHaveProperty("error");
});
