import { expect, test } from "bun:test";
import { scheduleExtension, scheduleOn } from "../../src/connectathon/schedule";
import { collectionExtension } from "../../src/forms/collection";
import { NS } from "../../src/model";
import type { ApprovedForms } from "./package";
import mappings from "./session-pages.json";
import { sessionLinks } from "./sessions";

const url = NS + "/Questionnaire/cfm-connectathon-session-proposal";
const coded = (code: string, display?: string) => ({ valueCoding: { code, display } });
const free = (valueString: string) => ({ valueString });

function fixture(storage: number, entries: unknown[][], options: unknown[] = []): ApprovedForms {
  const collection = "sessions-" + storage;
  const form = "q-" + storage;
  const items = [
    { resourceType: "Questionnaire", id: form, url, version: "1", item: [{ linkId: "tracks", answerOption: options }] },
    ...entries.map((answer, i) => ({
      resourceType: "QuestionnaireResponse",
      id: "answer-" + i,
      questionnaire: url + "|1",
      extension: [collectionExtension(collection)],
      item: [{ linkId: "tracks", answer }],
    })),
  ];
  return {
    format: 2,
    snapshot: "test",
    pages: [],
    collections: [
      {
        collection,
        storage,
        scope: "public",
        pages: [storage],
        form,
        system: "example",
        reviewer: "reviewer",
        count: entries.length,
        access: "all-records-and-fields",
      },
    ],
    resources: items.map((resource) => ({ scope: "public", resource })),
  };
}

test("session schedules use event-local pages and times, including repeated selection codes", () => {
  const first = fixture(
    403868468,
    [
      [
        coded("17", "FAST National Directory of Healthcare Provider and Services (NDH) and Da Vinci Plan Net"),
        coded("3", "CDS Hooks"),
      ],
    ],
    [coded("17", "FAST National Directory of Healthcare Provider and Services (NDH)")],
  );
  const second = fixture(510234559, [[coded("2", "CDS Hooks"), coded("3")]], [coded("3", "Clinical Reasoning")]);
  const realm = fixture(413056710, [
    [coded("8", "FAST National Directory of Healthcare Providers and Services (NDH) Track")],
  ]);
  for (const other of [second, realm]) {
    first.collections.push(...other.collections);
    first.resources.push(...other.resources);
  }
  const map = sessionLinks(first);
  expect(map.size).toBe(3);
  const entry = map.get("sessions-403868468")!;
  expect(entry).toEqual({
    event: "cf-391191767",
    zone: "America/New_York",
    tracks: { "17": "cf-404095056", "3": "cf-403865830" },
  });
  expect(scheduleOn({ id: "s", extension: [scheduleExtension(entry)] })).toEqual({ id: "s", ...entry });
  expect(map.get("sessions-510234559")?.tracks).toEqual({ "2": "cf-504662051", "3": "cf-504662379" });
  expect(map.get("sessions-413056710")).toEqual({
    event: "cf-413053484",
    zone: "America/Denver",
    tracks: { "8": "cf-413254019" },
  });
});

test("text session labels support multiple tracks and aliases without guessing from partial text", () => {
  const pkg = fixture(104570543, [
    [free("Clinical Reasoning; Da Vinci DEQM and Gaps in Care")],
    [free("Consent Management, Decision, and Enforcement Services")],
    [free("IPS")],
    [free("Da Vinci")],
    [],
  ]);
  expect(sessionLinks(pkg).get("sessions-104570543")).toEqual({
    event: "cf-104568828",
    zone: "UTC",
    tracks: {
      "Clinical Reasoning": "cf-104572475",
      "Da Vinci DEQM and Gaps in Care": "cf-104578412",
      "Consent Management, Decision, and Enforcement Services": "cf-104577875",
      IPS: "cf-104580036",
    },
  });
});

test("ambiguous codes, changed templates, private sources and unknown events never create false links", () => {
  const capture = 90347748;
  const pkg = fixture(capture, [
    [coded("3", "Bulk Data")],
    [coded("3", "Questionnaire")],
    [coded("3", "Bulk Data")],
    [coded("25", "FAST Hybrid/Intermediary Exchange")],
  ]);
  expect(sessionLinks(pkg).get("sessions-" + capture)?.tracks).toEqual({});
  pkg.resources[0].resource.url = url + "-other";
  expect(sessionLinks(pkg).size).toBe(0);
  pkg.resources[0].resource.url = url;
  pkg.collections[0].scope = "private";
  expect(sessionLinks(pkg).size).toBe(0);
  expect(sessionLinks(fixture(42, [[coded("3", "Bulk Data")]])).size).toBe(0);
});

test("reviewed aliases never conflict or cross event boundaries", () => {
  const owners = new Map<number, number>();
  for (const { event, zone, tracks } of Object.values(mappings)) {
    expect(() => new Intl.DateTimeFormat("en", { timeZone: zone })).not.toThrow();
    const names = new Set<string>();
    for (const [key, page] of Object.entries(tracks)) {
      const normalized = key.trim().toLowerCase().replace(/\s+/g, " ");
      expect(names.has(normalized)).toBe(false);
      names.add(normalized);
      expect(owners.get(page) ?? event).toBe(event);
      owners.set(page, event);
    }
  }
});

import { localizeSchedule } from "./sessions";
test("replace the exact local capture link and TBA checklist once, preserving other destinations", () => {
  const other = "[Other](https://confluence.hl7.org/spaces/FHIR/pages/120/Capture)";
  const original = "- Schedule Break Out Sessions here (link TBA).\n[Capture](https://confluence.hl7.org/spaces/FHIR/pages/12/Capture)\n" + other;
  const fixed = localizeSchedule(original, "cf-2", "cf-12");
  expect(fixed).toBe("- [View proposed breakout sessions](/pages/cf-2?sessions=1#sessions).\n[Capture](/pages/cf-12)\n" + other);
  expect(localizeSchedule(fixed, "cf-2", "cf-12")).toBe(fixed);
});
