import { expect, test } from "bun:test";
import { meetingIndex, seriesTitle, seedMinutes, priorQueries } from "./meetings";
import { fixedAgenda, liveBody, issueNavigator } from "./agenda";
import type { Page } from "../../src/wiki/model";

const tpl = { id: "tpl", title: "Design Minutes" };
const date = { day: "2026-12-09", series: tpl.title, zone: "America/Chicago" };
test("recognize only unambiguous calendar dates from the group’s own template", () => {
  const rows = [
    { id: "old", title: "Design Minutes CC 20261202" },
    { id: "cancel", title: "Design Minutes CC 2026-12-03 - Cancelled" },
    { id: "different", title: "Other Minutes CC 20261204" },
    { id: "invalid", title: "Design Minutes CC 2026-02-31" },
    { id: "explicit", title: "Renamed", meeting: date },
  ];
  const index = meetingIndex(rows, [tpl]);
  const group = index.bySeries.get("design minutes")!;
  expect(group.map((x) => x.id)).toEqual(["explicit", "cancel", "old"]);
  expect(group.find((r) => !r.cancelled && r.day < date.day)?.id).toBe("old");
  expect(seriesTitle(tpl.title, date.day, group.slice(2))).toBe("Design Minutes CC 20261209");
  expect(meetingIndex(rows, [tpl, { ...tpl, id: "ambiguous" }]).byId.size).toBe(1);
  expect(rows[0].meeting).toBeUndefined();
});
test("approval goes in the group’s existing slot and links the exact revision", () => {
  const template = {
    sections: [
      { title: "Minutes Approval:", markdown: "Vote" },
      { title: "Agenda", markdown: "Business" },
      { title: "Attendance", markdown: "Roll" },
    ],
  } as Page;
  const source = { id: "prior", versionId: "7", title: "Earlier minutes" } as Page;
  const out = seedMinutes(date, "- FHIR-3", source, template);
  expect(out).toHaveLength(3);
  expect(out[0].markdown).toContain("Vote");
  expect(out[0].markdown).toContain("(/pages/prior?version=7)");
  expect(out[1].markdown).toBe("Business\n\n- FHIR-3");
  expect(template.sections[1].markdown).toBe("Business");
});
test("pasted issue references remain in order, interleaved with prose", () => {
  expect(
    fixedAgenda("https://jira.hl7.org/browse/FHIR-23, FHIR-1; PSS-2\n- Discuss FHIR-3 with the group\n/browse/FHIR-9"),
  ).toBe("- FHIR-23\n- FHIR-1\n- PSS-2\n- Discuss FHIR-3 with the group\n- FHIR-9");
});
test("the issue navigator keeps columns, sort, context and quoted text", () => {
  const body = liveBody('summary ~ "in this space" OR tracker = FHIR ORDER BY updated DESC', ["key", "field:workgroup"]);
  expect(body).toEndWith("show key, workgroup");
  const browse = new URL(
    issueNavigator("in this space\n" + body + "\ndone = false", "FHIRI", ["key", "field:workgroup"]),
    "http://localhost",
  );
  expect(browse.searchParams.get("q")).toBe(
    '(space = FHIRI AND (summary ~ "in this space" OR tracker = FHIR) AND done = false) ORDER BY updated DESC',
  );
  expect(browse.searchParams.get("cols")).toBe("key,field:workgroup");
});
test("carry forward by reference and leave a template's own live list intact", () => {
  const template = { sections: [{ title: "Actions", markdown: "Record here" }] } as Page;
  const next = seedMinutes(date, "", undefined, template, true);
  expect(next[1].markdown).toContain("in this space\ndone = false");
  expect(seedMinutes(date, "", undefined, { ...template, sections: next }, true)).toEqual(next);
  expect(seedMinutes(date, "", undefined, undefined, false).some((x) => x.markdown.includes("```actions"))).toBeFalse();
});

test("reuse distinct live queries and an action source without cloning meeting records",()=>{
  const query="tracker = FHIR AND done = false\nshow key, status";
  const fence="```issues\n"+query+"\n```";
  const prior={id:"prior",title:"Minutes",versionId:"7",sections:[
    {title:"Agenda",markdown:fence+"\n\n"+fence},
    {title:"Minutes",markdown:"Last vote.\n- [ ] @anne Old item"}
  ]} as Page;
  expect(priorQueries(prior)).toEqual([query]);
  const template={sections:[{title:"Agenda",markdown:fence}]} as Page;
  const text=seedMinutes(date,"- New topic\n\n"+fence,prior,template,"previous").map(s=>s.markdown).join("\n");
  expect(text.split("tracker = FHIR")).toHaveLength(2);
  expect(text).toContain("New topic");
  expect(text).toContain('pageid = "prior"\ndone = false');
  expect(text).not.toContain("Old item");
  expect(text).not.toContain("Last vote");
});
