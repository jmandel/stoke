import { expect, test } from "bun:test";
import { directoryEntry, kickoffOf, safeMeetingLink, submittedSystems, withKickoff } from "./directory";
import { TRACK_EVENT, groupPeople, importSourceExt, participantCount, participantFromResponse } from "./model";
import { participationQuestionnaire, PP } from "./questionnaires";
import { responseFrom } from "../forms/model";
import type { Page } from "../wiki/model";

const base = {
  title: "Track",
  parent: "event",
  sections: [
    { title: "Properties", markdown: "- Type: Testing\n- Kickoff: 2026-12-01 9:00 AM ET <!-- date-time -->\n- Leads: A" },
    {
      title: "Links",
      markdown:
        "- [One](https://example.org/one)\n- [Join the kickoff call](https://example.org/old)\n- [Two](https://example.org/two)",
    },
    { title: "Scenarios", markdown: "Existing changes", sections: [{ title: "Check", markdown: "Steps" }] },
  ],
} as Page;

test("kickoff corrections preserve placement, hints, unrelated draft edits and join URL syntax", () => {
  const next = withKickoff(base, "2026-12-10", "11:30 AM ET", "https://example.org/new?test=1&x=2");
  expect(next.parent).toBe(base.parent);
  expect(next.sections[2]).toEqual(base.sections[2]);
  expect(next.sections[0].markdown).toBe(
    "- Type: Testing\n- Kickoff: 2026-12-10 11:30 AM ET <!-- date-time -->\n- Leads: A",
  );
  expect(next.sections[1].markdown).toBe(base.sections[1].markdown.replace("old", "new?test=1&x=2"));
  expect(kickoffOf(next)).toEqual({
    day: "2026-12-10",
    time: "11:30 AM ET",
    when: "2026-12-10 11:30 AM ET",
    link: "https://example.org/new?test=1&x=2",
  });
  expect(kickoffOf(base).day).toBe("2026-12-01");
  expect(kickoffOf(withKickoff(base, "2026-12-11", "", "")).link).toBe("");
});
test("add missing date without guessing a time and reject unsafe links or ambiguous dates", () => {
  const blank = { ...base, sections: [] };
  expect(kickoffOf(withKickoff(blank, "2026-12-08", "", "")).when).toBe("2026-12-08");
  expect(() => withKickoff(blank, "2026-02-29", "", "")).toThrow();
  expect(() => withKickoff(blank, "2026-12-01", "25:32", "")).toThrow();
  expect(() => withKickoff({ ...base, sections: [base.sections[0], base.sections[0]] }, "2026-12-08", "", "")).toThrow();
  expect(() => withKickoff(blank, "2026-12-01", "", "javascript:void(0)")).toThrow();
  expect(safeMeetingLink("https://name:pass@example.org")).toBe(false);
});
test("event directory uses explicit event membership and separates examples from imports", () => {
  const event = { url: TRACK_EVENT, valueReference: { reference: "Composition/event" } };
  const track = {
    id: "id",
    status: "final",
    title: "Protocol",
    extension: [event, importSourceExt({ pageId: "8", imported: "2026-12-01" })],
  };
  expect(directoryEntry(track, "event")).toMatchObject({ imported: true, example: false, kickoff: "" });
  expect(directoryEntry(track, "other")).toBeUndefined();
  expect(directoryEntry({ ...track, status: "preliminary" }, "event")).toBeUndefined();
  const extra = {
    ...track,
    title: "Imaging (example)",
    extension: [event, importSourceExt({ pageId: "4", note: "Drafted from smart-imaging.json", imported: "2026-12-01" })],
  };
  expect(directoryEntry(extra, "event")).toMatchObject({ example: true, imported: false });
});
test("group each participant's systems while excluding examples, drafts, other forms or subjects", () => {
  const q = participationQuestionnaire("track", "Track", ["Client"], ["Check"]);
  const qr = (id: string, example = false) =>
    responseFrom(
      q,
      { [PP.system]: id, [PP.org]: "Org", [PP.example]: example },
      { id, author: { reference: "Practitioner/u" }, subject: { reference: "Composition/track" } },
    );
  const rows = submittedSystems(
    [
      qr("A"),
      { ...qr("B"), status: "amended" },
      qr("sample", true),
      { ...qr("C"), status: "in-progress" },
      { ...qr("other"), subject: { reference: "Composition/different" } },
      { ...qr("other"), questionnaire: "different" },
    ],
    "track",
  );
  const people = rows.map(participantFromResponse);
  expect(people.map((p) => p.system)).toEqual(["A", "B"]);
  expect(participantCount(people)).toBe(1);
  expect(groupPeople(people, () => "User")).toHaveLength(1);
});

test("template kickoff placeholder is empty and is replaced or removed on date edit", () => {
  const old = { ...base, sections: [{ title: "Links", markdown: "- [Join the kickoff call](https://…)" }] };
  expect(kickoffOf(old).link).toBe("");
  const dated = withKickoff(old, "2026-05-12", "11:00 UTC", "");
  expect(kickoffOf(dated).when).toBe("2026-05-12 11:00 UTC");
  expect(dated.sections[0].markdown).not.toContain("https://…");
  const linked = withKickoff(old, "2026-05-12", "", "https://example.org/session");
  expect(linked.sections[0].markdown).toBe("- [Join the kickoff call](https://example.org/session)");
});
