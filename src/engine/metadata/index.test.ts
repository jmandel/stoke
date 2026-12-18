import { TRACK_EVENT } from "../../connectathon/model";
import { parseResource } from "../wire";
import { test, expect } from "bun:test";
import { COMMUNITY, EXT, NS } from "../../model";
import { EXT_PAGE } from "../../wiki/model";
import { EXT_ACTION } from "../../blocks/checklist";
import { EXT_PROP } from "../../blocks/properties";
import { EXT_MENTION } from "../../blocks/model";
import { SEARCH_PARAMS } from "../../conformance/search-params";
import {
  MEETING_EXT,
  affiliationId,
  meetingId,
  organizationId,
  photoId,
  roomLocationId,
  sessionId,
  toMeetingAffiliation,
  toMeetingBasic,
  toMeetingCommunication,
  toMeetingOrganization,
  toPhotoMedia,
  toRoomLocation,
  toSessionAppointment,
  toVenueLocation,
  venueLocationId,
} from "../../meetings/model";
import {
  extract,
  extractForParameters,
  extractLocated,
  indexTermsWithPresence,
  parametersFor,
  generation,
  presenceTerms,
  systemTokenTerms,
} from "./index";
import { indexedValues } from "../search/text";
import { expressionTypes } from "../search/traversal";
import { dateIndexMode } from "../query";
import core from "./r4.json";

const ref = (reference: string) => ({ reference });
const link = (url: string, r: string) => ({ url, valueReference: ref(r) });
const indexed = (url: string, system: string, code: string) => ({
  url,
  extension: [{ url: "index", valueCoding: { system, code } }],
});
const action = (owner: string, done: boolean) => ({
  url: EXT_ACTION,
  extension: [
    link("owner", owner),
    { url: "done", valueBoolean: done },
    { url: "index", valueCoding: { system: "https://example.org/" + owner, code: String(done) } },
  ],
});
const task = {
  resourceType: "Task",
  id: "t",
  meta: { lastUpdated: "2026-03-02T11:30:01.000+01:00", tag: [{ system: "urn:a", code: "a" }] },
  status: "in-progress",
  intent: "order",
  authoredOn: "2026-03",
  priority: "urgent",
  identifier: [{ value: "OPS-1", system: "urn:ops" }],
  owner: ref("Practitioner/a"),
  requester: ref("Practitioner/b"),
  partOf: [ref("Task/root/_history/8")],
  description: "A test",
  note: [{ text: "Review" }],
  businessStatus: {
    coding: [
      { code: "a", system: "urn:one" },
      { code: "a", system: "urn:two" },
      { code: "a", system: "urn:two" },
    ],
  },
  statusReason: { coding: [{ code: "changed" }] },
  restriction: { period: { end: "2026-05-01" } },
  extension: [
    link(EXT.issueTracker, "Basic/ops"),
    link(EXT.issueSpace, "Group/admin"),
    link(EXT.sprint, "Basic/s"),
    { url: EXT.label, valueCode: "example" },
    indexed(EXT.issueField, "urn:key", "one"),
    { url: EXT.link, extension: [link("target", "Task/r")] },
    { url: EXT.rank, valueDecimal: 0 },
  ],
};
const page = {
  resourceType: "Composition",
  status: "final",
  date: "2026-05-10T16:30:02.000Z",
  author: [ref("Practitioner/w"), ref("Practitioner/c")],
  title: "Résumé",
  identifier: { value: "doc" },
  extension: [
    link(EXT_PAGE.parent, "Composition/root"),
    { url: EXT_PAGE.fromTemplate, valueUri: "Composition/t/_history/3" },
    indexed(EXT_PROP, "urn:property", "test"),
    { url: EXT.link, extension: [link("target", "Task/z")] },
    link(EXT_MENTION, "Practitioner/a"),
    action("Practitioner/a", false),
    action("Practitioner/b", true),
    action("Practitioner/a", false),
    link(NS+"/StructureDefinition/structured-questionnaire", "Questionnaire/report"),
    link(TRACK_EVENT, "Composition/event"),
  ],
};
test("R4 and Stoke definitions compile and all Stoke expressions emit expected values", () => {
  expect(generation).toMatch(/^[a-f0-9]{64}$/);
  expect(core.package).toBe("hl7.fhir.r4.core#4.0.1");
  const fixtures: any[] = [
    { ...task, extension: [...task.extension, link(COMMUNITY.responsibleUnit, "Organization/pc")] },
    page,
    { resourceType: "Group", extension: [link(EXT.spaceTracker, "Basic/ops"), link(COMMUNITY.homeUnit, "Organization/pc")] },
    {
      resourceType: "Basic",
      extension: [
        link(EXT.trackerWorkflow, "Basic/w"),
        link(EXT.trackerFieldSet, "Basic/f"),
        link(COMMUNITY.relatedSpace, "Group/project"),
        link(NS + "/StructureDefinition/collection-home", "Composition/a"),
        { url: NS + "/StructureDefinition/collection-questionnaire", valueCanonical: NS + "/Questionnaire/q" },
        { url: MEETING_EXT.kind, valueCode: "wgm" },
        { url: MEETING_EXT.period, valuePeriod: { start: "2025-09-13", end: "2025-09-19" } },
      ],
    },
    { resourceType: "Media", partOf: [ref("Basic/whova-ev-septw-202509")] },
    { resourceType: "Communication", about: [ref("Basic/whova-ev-septw-202509")] },
    {
      resourceType: "Questionnaire",
      useContext: [{ valueReference: ref("Group/a") }],
      extension: [
        link(MEETING_EXT.meeting, "Basic/whova-ev-septw-202509"),
        link(MEETING_EXT.pollSubject, "Appointment/whova-sess-1"),
      ],
    },
    {
      resourceType: "OrganizationAffiliation",
      extension: [link(MEETING_EXT.meeting, "Basic/whova-ev-septw-202509")],
    },
    {
      resourceType: "QuestionnaireResponse",
      extension: [link(NS+"/StructureDefinition/form-collection","Basic/test"), { url: EXT.transitionRecord, extension: [{ url: "code", valueCode: "resolve" }] }],
    },
  ];
  for (const sp of SEARCH_PARAMS) {
    const fixture = fixtures.find((f) => f.resourceType === sp.base);
    expect(parametersFor(sp.base).find((p) => p.code === sp.code)?.expression).toBe(sp.expression);
    expect(
      extract(fixture).some((v) => v.code === sp.code && v.type === sp.type),
      sp.id
    ).toBe(true);
  }
  for (const base of new Set(core.definitions.flatMap((d) => d.base))) {
    if (base !== "Resource") expect(extract({ resourceType: base })).toEqual([]);
  }
});
test("Task indexing preserves values, lexical dates, systems and version references", () => {
  const before = JSON.stringify(task);
  const rows = extract(task);
  expect(JSON.stringify(task)).toBe(before);
  expect(rows).toEqual(
    expect.arrayContaining([
      { code: "_id", type: "token", value: "t" },
      { code: "_lastUpdated", type: "date", value: "2026-03-02T11:30:01.000+01:00" },
      { code: "_tag", type: "token", system: "urn:a", value: "a" },
      { code: "status", type: "token", value: "in-progress" },
      { code: "authored-on", type: "date", value: "2026-03" },
      { code: "identifier", type: "token", system: "urn:ops", value: "OPS-1" },
      { code: "tracker", type: "reference", value: "Basic/ops" },
      { code: "space", type: "reference", value: "Group/admin" },
      { code: "owner", type: "reference", value: "Practitioner/a" },
      { code: "part-of", type: "reference", value: "Task/root/_history/8" },
      { code: "field", type: "token", system: "urn:key", value: "one" },
      { code: "rank", type: "number", value: "0" },
      { code: "priority-order", type: "number", value: "3" },
      { code: "status-order", type: "number", value: "3" },
    ])
  );
  expect(rows.filter((r) => r.code === "business-status").map((r) => r.system)).toEqual(["urn:one", "urn:two"]);
});
test("Page indexing keeps distinct repetition paths, including repeated false flags", () => {
  const rows = extract(page);
  expect(rows).toEqual(
    expect.arrayContaining([
      { code: "identifier", type: "token", value: "doc" },
      { code: "status", type: "token", value: "final" },
      { code: "title", type: "string", value: "Résumé" },
      { code: "date", type: "date", value: page.date },
      { code: "author", type: "reference", value: "Practitioner/c" },
      { code: "action-done", type: "token", value: "false" },
    ])
  );
  const located = extractLocated(page);
  expect(located.filter((x) => x.code === "action-done").map((x) => [x.path, x.value])).toEqual([
    ["Composition.extension[5].extension[1].value", "false"],
    ["Composition.extension[6].extension[1].value", "true"],
    ["Composition.extension[7].extension[1].value", "false"],
  ]);
  expect(located.filter((x) => x.code === "action-owner")[1]).toMatchObject({
    path: "Composition.extension[6].extension[0].value",
    value: "Practitioner/b",
  });
  expect(rows.filter((r) => r.code === "action-owner-done").map((r) => [r.system, r.value])).toEqual([
    ["https://example.org/Practitioner/a", "false"],
    ["https://example.org/Practitioner/b", "true"],
  ]);
});
test("Primitive extensions, empty codings and display-only references do not invent values", () => {
  const person = {
    resourceType: "Practitioner",
    active: false,
    name: [
      { family: "García", given: ["José", "Luis"] },
      { _family: { extension: [{ url: "urn:example", valueCode: "x" }] } },
    ],
  };
  const rows = extract(person);
  expect(rows.filter((r) => r.code === "family")).toEqual([{ code: "family", type: "string", value: "García" }]);
  expect(rows.filter((r) => r.code === "name").map((r) => r.value)).toEqual(["García", "José", "Luis"]);
  expect(rows).toContainEqual({ code: "active", type: "token", value: "false" });
  expect(
    extract({
      resourceType: "Task",
      owner: { display: "Alice" },
      code: { text: "Empty", coding: [{ display: "Text" }] },
    })
  ).toEqual([]);
  expect(() => extract({})).toThrow("resourceType");
});

test("decimal postings preserve scale, exponent and digits beyond JS precision", () => {
  for (const token of ["2.00", "2e2", "2.000000000000000001", "-0.0", "1e-500"]) {
    const task = parseResource(`{"resourceType":"Task","extension":[{"url":"${EXT.rank}","valueDecimal":${token}}]}`);
    expect(extract(task).find(t => t.code === "rank")?.value).toBe(token);
  }
  expect(() => extract({
    resourceType: "Task", extension: [{url: EXT.rank, valueString: "NaN"}],
  })).toThrow("Invalid or unsupported indexed number");
});

test("complex presence exceptions and system-only tokens emit reserved @present and @system rows", () => {

  const exceptions = {
    resourceType: "Task",
    id: "ex",
    status: "requested",
    intent: "order",
    owner: { display: "Alice" },
    requester: { identifier: { system: "urn:staff", value: "S-1" } },
    code: { text: "Unstructured", coding: [{ display: "No code" }] },
    statusReason: { text: "Waiting" },
    identifier: [{ system: "urn:only-system" }],
  };
  // extract() never fabricates token or reference values.
  expect(extract(exceptions).filter(r => ["owner", "requester", "code", "resolution", "identifier"].includes(r.code))).toEqual([]);
  expect(presenceTerms(exceptions)).toEqual([
    { code: "@present", type: "string", value: "code" },
    { code: "@present", type: "string", value: "identifier" },
    { code: "@present", type: "string", value: "owner" },
    { code: "@present", type: "string", value: "requester" },
    { code: "@present", type: "string", value: "resolution" },
    { code: "@present", type: "string", value: "involves" },
  ]);
  expect(systemTokenTerms(exceptions)).toEqual([
    { code: "@system", type: "token", value: "identifier", system: "urn:only-system" },
  ]);
  // Preserve the entire generation 8 prefix (excluding _id/_lastUpdated which
  // resolve directly from resource.key and revision.recorded) including exception ordinals.
  expect(indexedValues(exceptions)).toEqual([
    ...extract(exceptions).filter((t) => t.code !== "_id" && t.code !== "_lastUpdated"),
    ...presenceTerms(exceptions),
    ...systemTokenTerms(exceptions),
    { code: "@text:code", type: "string", value: "Unstructured" },
    { code: "@text:code", type: "string", value: "No code" },
    { code: "@ref-id:requester", type: "token", system: "urn:staff", value: "S-1" },
    { code: "@text:resolution", type: "string", value: "Waiting" },
    { code: "@ref-id:involves", type: "token", system: "urn:staff", value: "S-1" },
  ]);

  // When any repetition produces a searchable value, no @present exception is stored,
  // while system-only repetitions still preserve their system via @system without cross-binding.
  const mixed = {
    resourceType: "Task",
    id: "mix",
    status: "requested",
    intent: "order",
    code: { text: "Has code", coding: [{ system: "urn:members" }, { system: "urn:members" }, { display: "No code" }, { system: "urn:other", code: "c1" }] },
    identifier: [{ system: "urn:only-system" }, { system: "urn:full", value: "ID-1" }],
    partOf: [{ display: "No ref" }, { reference: "Task/root" }],
  };
  expect(presenceTerms(mixed)).toEqual([]);
  expect(systemTokenTerms(mixed)).toEqual([
    { code: "@system", type: "token", value: "code", system: "urn:members" },
    { code: "@system", type: "token", value: "identifier", system: "urn:only-system" },
  ]);

  // Extension valueCoding emits @system, while Quantity without code never emits @system.
  const extTask = {
    resourceType: "Task",
    id: "ext-tok",
    status: "requested",
    intent: "order",
    extension: [
      { url: EXT.label, valueCoding: { system: "urn:label-sys" } },
      { url: EXT.issueField, extension: [{ url: "index", valueQuantity: { system: "http://unitsofmeasure.org", value: 5 } }] },
    ],
  };
  expect(systemTokenTerms(extTask)).toEqual([
    { code: "@system", type: "token", value: "label", system: "urn:label-sys" },
  ]);

  // Extension-only primitives do not trigger @present; HumanName with non-indexed fields does.
  expect(presenceTerms({
    resourceType: "Practitioner",
    name: [{ _family: { extension: [{ url: "urn:example", valueCode: "x" }] } }],
  })).toEqual([]);
  expect(presenceTerms({
    resourceType: "Practitioner",
    name: [{ use: "official" }],
  })).toEqual([{ code: "@present", type: "string", value: "name" }]);
});

test("R4-210 extracts Period and Timing intervals, offsets, precision, located paths and complex presence", () => {

  const roleDateParam = {
    url: "http://hl7.org/fhir/SearchParameter/PractitionerRole-date",
    code: "date",
    type: "date",
    expression: "PractitionerRole.period",
  };
  const obsDateParam = {
    url: "http://hl7.org/fhir/SearchParameter/clinical-date",
    code: "date",
    type: "date",
    expression: "Observation.effective",
  };
  const srOccParam = {
    url: "http://hl7.org/fhir/SearchParameter/ServiceRequest-occurrence",
    code: "occurrence",
    type: "date",
    expression: "ServiceRequest.occurrence",
  };

  // Closed Period with offsets and partial precision.
  const closed = extractForParameters(
    {
      resourceType: "PractitionerRole",
      period: { start: "2024-01-01T09:00:00+02:00", end: "2024-06-30" },
    },
    [roleDateParam]
  );
  expect(closed.terms).toEqual([
    { code: "date", type: "date", value: "2024-01-01T09:00:00+02:00/2024-06-30" },
  ]);
  expect(closed.located).toEqual([
    {
      code: "date",
      type: "date",
      value: "2024-01-01T09:00:00+02:00/2024-06-30",
      path: "PractitionerRole.period",
    },
  ]);
  expect(closed.presence).toEqual([]);

  // Open-ended Period (no end).
  const openEnd = extractForParameters(
    { resourceType: "PractitionerRole", period: { start: "2024-01-01" } },
    [roleDateParam]
  );
  expect(openEnd.terms).toEqual([{ code: "date", type: "date", value: "2024-01-01/" }]);
  expect(openEnd.presence).toEqual([]);

  // Open-started Period (no start).
  const openStart = extractForParameters(
    { resourceType: "PractitionerRole", period: { end: "2024-06-30" } },
    [roleDateParam]
  );
  expect(openStart.terms).toEqual([{ code: "date", type: "date", value: "/2024-06-30" }]);
  expect(openStart.presence).toEqual([]);

  // Extension-only Period emits neither a date term nor @present.
  const extOnlyPeriod = extractForParameters(
    {
      resourceType: "PractitionerRole",
      period: { _start: { extension: [{ url: "urn:example", valueCode: "unknown" }] } },
    },
    [roleDateParam]
  );
  expect(extOnlyPeriod.terms).toEqual([]);
  expect(extOnlyPeriod.presence).toEqual([]);

  // Timing uses FHIR R4 outer limits: one spanning interval across events and repeat.boundsPeriod.
  const janSpan = extractForParameters(
    {
      resourceType: "Observation",
      effectiveTiming: {
        event: ["2024-01-31", null, "2024-01-01"],
        _event: [null, { extension: [{ url: "urn:x", valueCode: "y" }] }, null],
      },
    },
    [obsDateParam]
  );
  expect(janSpan.terms).toEqual([{ code: "date", type: "date", value: "2024-01-01/2024-01-31" }]);
  expect(janSpan.located).toEqual([
    { code: "date", type: "date", value: "2024-01-01/2024-01-31", path: "Observation.effective" },
  ]);
  expect(janSpan.presence).toEqual([]);

  // Timing combining events and explicit repeat.boundsPeriod takes outer limits in UTC across offsets & precision.
  const combinedTiming = extractForParameters(
    {
      resourceType: "Observation",
      effectiveTiming: {
        event: ["2024-01-15T01:00:00+02:00", "2024-03-01"],
        repeat: {
          boundsPeriod: { start: "2024-01-15T00:00:00Z", end: "2024-06" },
          frequency: 2,
          period: 1,
          periodUnit: "d",
        },
      },
    },
    [obsDateParam]
  );
  // 2024-01-15T01:00:00+02:00 (2024-01-14T23:00Z) is earlier than 2024-01-15T00:00Z; end is 2024-06.
  expect(combinedTiming.terms).toEqual([
    { code: "date", type: "date", value: "2024-01-15T01:00:00+02:00/2024-06" },
  ]);
  expect(combinedTiming.presence).toEqual([]);

  // Timing with mixed precision where broader date envelops narrower instant on both ends.
  const mixedPrecisionTiming = extractForParameters(
    {
      resourceType: "Observation",
      effectiveTiming: { event: ["2024-01-01T12:00:00Z", "2024-01-01"] },
    },
    [obsDateParam]
  );
  expect(mixedPrecisionTiming.terms).toEqual([
    { code: "date", type: "date", value: "2024-01-01/2024-01-01" },
  ]);

  // Timing with open-ended boundsPeriod and open-started boundsPeriod.
  const openTiming = extractForParameters(
    {
      resourceType: "ServiceRequest",
      occurrenceTiming: { repeat: { boundsPeriod: { start: "2025-01-01" } } },
    },
    [srOccParam]
  );
  expect(openTiming.terms).toEqual([{ code: "occurrence", type: "date", value: "2025-01-01/" }]);
  expect(openTiming.presence).toEqual([]);

  const openStartTiming = extractForParameters(
    {
      resourceType: "ServiceRequest",
      occurrenceTiming: {
        event: ["2024-01-15"],
        repeat: { boundsPeriod: { end: "2024-06-30" } },
      },
    },
    [srOccParam]
  );
  expect(openStartTiming.terms).toEqual([
    { code: "occurrence", type: "date", value: "/2024-06-30" },
  ]);

  // Timing with event + repeat (boundsDuration/recurrence without boundsPeriod) stays open-ended.
  const anchoredRepeat = extractForParameters(
    {
      resourceType: "ServiceRequest",
      occurrenceTiming: {
        event: ["2024-01-10"],
        repeat: { boundsDuration: { value: 5, unit: "d" }, frequency: 1, period: 1, periodUnit: "d" },
      },
    },
    [srOccParam]
  );
  expect(anchoredRepeat.terms).toEqual([
    { code: "occurrence", type: "date", value: "2024-01-10/" },
  ]);

  // Unanchored Timing with only non-date schedule metadata (no event, no boundsPeriod) records @present.
  const repeatOnly = extractForParameters(
    {
      resourceType: "ServiceRequest",
      occurrenceTiming: {
        code: { text: "BID" },
        repeat: { frequency: 2, period: 1, periodUnit: "d" },
      },
    },
    [srOccParam]
  );
  expect(repeatOnly.terms).toEqual([]);
  expect(repeatOnly.presence).toEqual([
    { code: "@present", type: "string", value: "occurrence" },
  ]);

  // Choice-path resolution in expressionTypes & fail-safe dateIndexMode (never applies 1-year floor to [x] intervals).
  expect(expressionTypes("Observation.effective", "Observation")).toEqual([
    "dateTime",
    "Period",
    "Timing",
    "instant",
  ]);
  expect(expressionTypes("ServiceRequest.occurrence", "ServiceRequest")).toEqual([
    "dateTime",
    "Period",
    "Timing",
  ]);
  expect(expressionTypes("Procedure.performed", "Procedure")).toEqual([
    "dateTime",
    "Period",
    "string",
    "Age",
    "Range",
  ]);
  expect(expressionTypes("Timing.repeat.boundsPeriod", "Timing")).toEqual(["Period"]);
  expect(expressionTypes("Composition.date", "Composition")).toEqual(["dateTime"]);
  expect(expressionTypes("PractitionerRole.period", "PractitionerRole")).toEqual(["Period"]);

  // dateIndexMode disables the primitive 1-year floor for choice paths, Period, Timing and unresolved expressions.
  expect(
    dateIndexMode("Observation", {
      url: "http://hl7.org/fhir/SearchParameter/clinical-date",
      code: "date",
      type: "date",
      expression: "Observation.effective",
    })
  ).toBe("interval");
  expect(
    dateIndexMode("ServiceRequest", {
      url: "http://hl7.org/fhir/SearchParameter/ServiceRequest-occurrence",
      code: "date",
      type: "date",
      expression: "ServiceRequest.occurrence",
    })
  ).toBe("interval");
  expect(
    dateIndexMode("PractitionerRole", {
      url: "http://hl7.org/fhir/SearchParameter/PractitionerRole-date",
      code: "date",
      type: "date",
      expression: "PractitionerRole.period",
    })
  ).toBe("interval");
  expect(
    dateIndexMode("Composition", {
      url: "http://hl7.org/fhir/SearchParameter/clinical-date",
      code: "date",
      type: "date",
      expression: "Composition.date | Observation.effective",
    })
  ).toBe(true);
  expect(
    dateIndexMode("Task", {
      url: "https://example.org/unknown-date-ext",
      code: "date",
      type: "date",
      expression: "Task.extension('urn:unknown').value",
    })
  ).toBe("interval");

  // Reject slashes inside primitive or Period endpoints.
  expect(() =>
    extractForParameters(
      { resourceType: "PractitionerRole", period: { start: "2024-01-01/2024-02-01" } },
      [roleDateParam]
    )
  ).toThrow("Unexpected value");
});

test("R4-101 extracts Organization active, identifier, name/alias, partof and presence/system exceptions", () => {
  const org = {
    resourceType: "Organization",
    id: "smart",
    active: true,
    name: "SMART Health IT",
    alias: ["SMART", "SMART Health IT"],
    identifier: [
      { system: "urn:orgs", value: "SMART-01" },
      { system: "urn:org-sys-only" },
    ],
    partOf: { reference: "Organization/bch" },
  };
  const rows = extract(org);
  expect(rows).toEqual(
    expect.arrayContaining([
      { code: "active", type: "token", value: "true" },
      { code: "identifier", type: "token", system: "urn:orgs", value: "SMART-01" },
      { code: "name", type: "string", value: "SMART Health IT" },
      { code: "name", type: "string", value: "SMART" },
      { code: "partof", type: "reference", value: "Organization/bch" },
    ])
  );
  expect(rows.filter((r) => r.code === "name")).toHaveLength(2);
  expect(systemTokenTerms(org)).toEqual([
    { code: "@system", type: "token", value: "identifier", system: "urn:org-sys-only" },
  ]);

  const exceptions = {
    resourceType: "Organization",
    id: "org-ex",
    identifier: [{ system: "urn:only-org" }],
    partOf: { display: "Unresolved parent" },
  };
  expect(presenceTerms(exceptions)).toEqual([
    { code: "@present", type: "string", value: "identifier" },
    { code: "@present", type: "string", value: "partof" },
  ]);
  expect(systemTokenTerms(exceptions)).toEqual([
    { code: "@system", type: "token", value: "identifier", system: "urn:only-org" },
  ]);
});

test("R4-102 extracts PractitionerRole active, date Period, organization, practitioner, role and exceptions", () => {
  const role = {
    resourceType: "PractitionerRole",
    id: "pr-1",
    active: true,
    period: { start: "2024-01-01", end: "2026-12-31" },
    practitioner: { reference: "Practitioner/mandel" },
    organization: { reference: "Organization/smart" },
    code: [
      { coding: [{ system: "urn:roles", code: "lead" }, { system: "urn:role-sys-only" }] },
    ],
  };
  expect(extract(role)).toEqual(
    expect.arrayContaining([
      { code: "active", type: "token", value: "true" },
      { code: "date", type: "date", value: "2024-01-01/2026-12-31" },
      { code: "organization", type: "reference", value: "Organization/smart" },
      { code: "practitioner", type: "reference", value: "Practitioner/mandel" },
      { code: "role", type: "token", system: "urn:roles", value: "lead" },
    ])
  );
  expect(systemTokenTerms(role)).toEqual([
    { code: "@system", type: "token", value: "role", system: "urn:role-sys-only" },
  ]);

  // Open-ended and open-started Period plus text-only role (@present).
  expect(
    extract({
      resourceType: "PractitionerRole",
      id: "pr-open",
      period: { start: "2025-01-01" },
    }).find((r) => r.code === "date")
  ).toEqual({ code: "date", type: "date", value: "2025-01-01/" });
  expect(
    extract({
      resourceType: "PractitionerRole",
      id: "pr-past",
      period: { end: "2023-12-31" },
    }).find((r) => r.code === "date")
  ).toEqual({ code: "date", type: "date", value: "/2023-12-31" });
  expect(
    presenceTerms({
      resourceType: "PractitionerRole",
      id: "pr-text-role",
      code: [{ text: "Advisor" }],
      organization: { display: "External Org" },
    })
  ).toEqual([
    { code: "@present", type: "string", value: "organization" },
    { code: "@present", type: "string", value: "role" },
  ]);
});

test("R4-201 extracts Reference.identifier into internal @ref-id and @system postings without polluting extract()", () => {

  const task = {
    resourceType: "Task",
    id: "t-ref-id",
    status: "requested",
    intent: "order",
    owner: { identifier: { system: "urn:staff", value: "S-1" } },
    requester: {
      reference: "Practitioner/p1",
      identifier: { value: "BARE-9" },
    },
    partOf: [
      { identifier: { system: "urn:ref-sys-only" } },
      { reference: "Task/missing", identifier: { system: "urn:ext", value: "EXT-1" } },
    ],
  };
  // Ordinary extract() never fabricates owner reference strings from Reference.identifier.
  expect(extract(task).filter((r) => r.code === "owner")).toEqual([]);
  const indexed = indexTermsWithPresence(task);
  expect(indexed.extras).toEqual(
    expect.arrayContaining([
      { code: "@ref-id:owner", type: "token", system: "urn:staff", value: "S-1" },
      { code: "@ref-id:requester", type: "token", value: "BARE-9" },
      { code: "@ref-id:part-of", type: "token", system: "urn:ext", value: "EXT-1" },
    ])
  );
  expect(indexed.presence).toContainEqual({ code: "@present", type: "string", value: "owner" });
  expect(indexed.systemTokens).toContainEqual({
    code: "@system",
    type: "token",
    value: "@ref-id:part-of",
    system: "urn:ref-sys-only",
  });
});

test("R4-202 extracts Identifier :of-type per (Identifier, Coding) pair without cross-combination", () => {

  const prac = {
    resourceType: "Practitioner",
    id: "p-oftype",
    identifier: [
      {
        type: {
          coding: [
            { system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MR" },
            { system: "urn:alt", code: "LOCAL" },
          ],
        },
        value: "111",
      },
      {
        type: {
          coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "DL" }],
        },
        value: "222",
      },
      // Missing coding.system or value emits no @id-type row.
      { type: { coding: [{ code: "NO-SYS" }] }, value: "333" },
      { type: { coding: [{ system: "urn:s", code: "NO-VAL" }] } },
    ],
  };
  const indexed = indexTermsWithPresence(prac);
  expect(indexed.extras).toEqual([
    {
      code: "@id-type:identifier",
      type: "token",
      system: JSON.stringify(["http://terminology.hl7.org/CodeSystem/v2-0203", "MR"]),
      value: "111",
    },
    {
      code: "@id-type:identifier",
      type: "token",
      system: JSON.stringify(["urn:alt", "LOCAL"]),
      value: "111",
    },
    {
      code: "@id-type:identifier",
      type: "token",
      system: JSON.stringify(["http://terminology.hl7.org/CodeSystem/v2-0203", "DL"]),
      value: "222",
    },
  ]);
});

test("R4-203 extracts Token :text display and concept text without altering extract() or @present", () => {

  const task = {
    resourceType: "Task",
    id: "t-text",
    meta: { tag: [{ system: "urn:tags", code: "t1", display: "Priority Tag" }] },
    status: "requested",
    intent: "order",
    code: { text: "Café Review" },
    businessStatus: {
      text: "Blocked Concept",
      coding: [
        { system: "urn:s", code: "c1", display: "Waiting Vendor" },
        { system: "urn:s", code: "c2", display: "Escalated Review" },
      ],
    },
    identifier: [
      {
        type: {
          text: "Local Ticket",
          coding: [{ system: "urn:t", code: "TK", display: "Ticket Number" }],
        },
        value: "T-1",
      },
    ],
  };
  // extract() keeps code equality untouched (no code row for text-only Task.code).
  expect(extract(task).filter((r) => r.code === "code")).toEqual([]);
  const indexed = indexTermsWithPresence(task);
  expect(indexed.presence).toContainEqual({ code: "@present", type: "string", value: "code" });
  expect(indexed.extras).toEqual(
    expect.arrayContaining([
      { code: "@text:_tag", type: "string", value: "Priority Tag" },
      { code: "@text:code", type: "string", value: "Café Review" },
      { code: "@text:business-status", type: "string", value: "Blocked Concept" },
      { code: "@text:business-status", type: "string", value: "Waiting Vendor" },
      { code: "@text:business-status", type: "string", value: "Escalated Review" },
      { code: "@text:identifier", type: "string", value: "Local Ticket" },
      { code: "@text:identifier", type: "string", value: "Ticket Number" },
    ])
  );
});

test("target type predicates preserve local and remote literals and restrict contained references", () => {
  const patient = (value: any) => extract({
    resourceType: "Task",
    for: value,
    contained: [{ resourceType: "Patient", id: "inside" }, { resourceType: "Group", id: "other" }],
  }).filter(p => p.code === "patient").map(p => p.value);
  for (const literal of ["Patient/p", "Patient/p/_history/3", "https://other.example/r4/Patient/p", "#inside"])
    expect(patient(ref(literal))).toEqual([literal]);
  for (const literal of ["Group/p", "#other", "#unknown", "https://other.example/r4/Group/p?url=Patient/p"])
    expect(patient(ref(literal))).toEqual([]);
  expect(patient({reference:"Group/p",type:"Patient"})).toEqual([]);
  expect(patient({reference:"urn:uuid:de9020b2-5d5f-4463-bb15-169fef5abe90",type:"Patient"})).toHaveLength(1);
  for (const [type, code] of [["Task","patient"], ["Basic","patient"], ["Appointment","practitioner"],
    ["Appointment","location"], ["QuestionnaireResponse","item-subject"]]) {
    const p = parametersFor(type).find(p => p.code === code)!;
    expect(expressionTypes(p.expression, type)).toEqual(["Reference"]);
  }
});

test("FHIRPath unions keep the first located value across equivalent branches", () => {
  const org = extractLocated({resourceType: "Organization", name: "ABC", alias: ["ABC", "DEF"]});
  expect(org.filter(t => t.code === "name").map(t => [t.value, t.path])).toEqual([
    ["ABC", "Organization.name"], ["DEF", "Organization.alias[1]"],
  ]);
  const device = extractLocated({
    resourceType: "Device",
    deviceName: [{name: "ABC", type: "user-friendly-name"}],
    type: {coding: [{display: "ABC"}]},
  });
  expect(device.filter(t => t.code === "device-name").map(t => t.path)).toEqual(["Device.deviceName[0].name"]);
});

test("generation 15 preserves literal Reference.type in identifier and presence postings", () => {
  const terms = (type: string) => indexTermsWithPresence({
    resourceType: "Task", id: "t", status: "requested", intent: "order",
    for: { type, identifier: { value: "id" } },
  });
  const url = terms("http://hl7.org/fhir/StructureDefinition/Patient");
  expect(url.extras.map(t => t.code)).toEqual(["@ref-id:subject"]);
  expect(url.presence.map(t => t.value)).toEqual(["subject"]);
  expect(terms("Patient").extras.map(t => t.code)).toContain("@ref-id:patient");
});

test("generation 19 extracts Meetings R4 and custom search parameters", () => {
  const evId = "septw_202509";
  const mId = meetingId(evId);
  const vId = venueLocationId(evId);
  const rId = roomLocationId(evId, "967565");

  const meeting = toMeetingBasic({
    id: mId, eventId: evId, title: "39th WGM", kind: "wgm", mode: "in-person",
    startDate: "2025-09-13", endDate: "2025-09-19", venueLocationId: vId, tracks: [],
  });
  const mTerms = extract(meeting);
  expect(mTerms).toContainEqual({ code: "meeting-kind", type: "token", value: "wgm" });
  expect(mTerms.some(t => t.code === "meeting-date" && t.type === "date")).toBe(true);

  const venue = toVenueLocation({
    id: vId, eventId: evId, name: "Wyndham Grand", mode: "in-person",
    city: "Pittsburgh", latitude: 40.441, longitude: -80.005, managingOrganizationRef: "Organization/hl7",
  });
  const vTerms = extract(venue);
  expect(vTerms).toContainEqual({ code: "name", type: "string", value: "Wyndham Grand" });
  expect(vTerms).toContainEqual({ code: "address-city", type: "string", value: "Pittsburgh" });
  expect(vTerms).toContainEqual({ code: "near", type: "special", value: "40.441,-80.005" });
  expect(vTerms).toContainEqual({ code: "organization", type: "reference", value: "Organization/hl7" });

  const room = toRoomLocation({ id: rId, eventId: evId, locId: "967565", name: "Benedum", venueLocationId: vId });
  expect(extract(room)).toContainEqual({ code: "partof", type: "reference", value: `Location/${vId}` });

  const session = toSessionAppointment({
    id: sessionId(evId, "5001"), eventId: evId, sessionId: "5001", meetingId: mId,
    title: "FHIR-I Q1", status: "fulfilled", kind: "wgm", start: "2025-09-15T13:00:00Z",
    roomLocationId: rId, tracks: [{ id: "101", name: "FHIR-I" }],
    speakers: [{ name: "Josh Mandel", practitionerId: "p-josh" }],
  });
  const sTerms = extract(session);
  expect(sTerms).toContainEqual({ code: "appointment-type", type: "token", system: "https://stoke.exe.xyz/fhir/CodeSystem/appointment-type", value: "meeting-session" });
  expect(sTerms).toContainEqual({ code: "service-category", type: "token", system: "https://stoke.exe.xyz/fhir/CodeSystem/meeting-kind", value: "wgm" });
  expect(sTerms).toContainEqual({ code: "supporting-info", type: "reference", value: `Basic/${mId}` });
  expect(sTerms).toContainEqual({ code: "location", type: "reference", value: `Location/${rId}` });
  expect(sTerms).toContainEqual({ code: "practitioner", type: "reference", value: "Practitioner/p-josh" });

  const photo = toPhotoMedia({
    id: photoId(evId, "s1"), eventId: evId, slideId: "s1", meetingId: mId,
    venueLocationId: vId, created: "2025-09-14T18:00:00Z", sharerPractitionerId: "p-josh",
    url: "/fhir/Binary/whova-b-" + "a".repeat(32),
  });
  const pTerms = extract(photo);
  expect(pTerms).toContainEqual({ code: "part-of", type: "reference", value: `Basic/${mId}` });
  expect(pTerms).toContainEqual({ code: "subject", type: "reference", value: `Location/${vId}` });
  expect(pTerms).toContainEqual({ code: "operator", type: "reference", value: "Practitioner/p-josh" });

  const comm = toMeetingCommunication({
    id: "whova-qa-test", eventId: evId, meetingId: mId, kind: "meeting-qa",
    partOfRef: `Appointment/${session.id}`, body: "Question?",
  });
  expect(extract(comm)).toContainEqual({ code: "about", type: "reference", value: `Basic/${mId}` });

  const org = toMeetingOrganization({ id: organizationId("Firely"), name: "Firely", kind: "sponsor" });
  expect(extract(org)).toContainEqual({ code: "type", type: "token", system: "https://stoke.exe.xyz/fhir/CodeSystem/meeting-organization-type", value: "meeting-sponsor" });

  const aff = toMeetingAffiliation({
    id: affiliationId(evId, "sponsor", "1"), eventId: evId, meetingId: mId, kind: "sponsor",
    organizationId: org.id, organizationName: "Firely", primaryOrganizationRef: "Organization/hl7",
    startDate: "2025-09-13", endDate: "2025-09-19",
  });
  const aTerms = extract(aff);
  expect(aTerms).toContainEqual({ code: "participating-organization", type: "reference", value: `Organization/${org.id}` });
  expect(aTerms).toContainEqual({ code: "primary-organization", type: "reference", value: "Organization/hl7" });
  expect(aTerms).toContainEqual({ code: "active", type: "token", value: "true" });
  expect(aTerms).toContainEqual({ code: "meeting", type: "reference", value: `Basic/${mId}` });
});
