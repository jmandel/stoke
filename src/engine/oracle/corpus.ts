// Deterministic seeded PRNG + randomized/adversarial multi-scope FHIR R4 corpus
// covering all 11 target resource types plus supporting Basic resources.

import type { OracleAccess } from "./reference";

export const ORACLE_BASE = "http://localhost/fhir";
const EXT = "https://stoke.exe.xyz/fhir/StructureDefinition/";
const FIELD_SYS = "https://stoke.exe.xyz/fhir/field/";

/** Deterministic Mulberry32 PRNG. */
export function makeRng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min: number, maxInclusive: number): number {
      return min + Math.floor(next() * (maxInclusive - min + 1));
    },
    pick<T>(arr: readonly T[]): T {
      return arr[Math.floor(next() * arr.length)];
    },
    chance(p: number): boolean {
      return next() < p;
    },
  };
}

export type SeededRow = { scope: string; resource: any };

const SCOPES = ["public", "public", "public", "space:alpha", "space:beta", "user:alice", "authority"] as const;

const ADVERSARIAL_DATES = [
  "2024-02-29", // leap day
  "2025", // year precision
  "2025-02", // month precision
  "2025-06-15", // date precision
  "2025-12-31T23:30:00Z", // year boundary UTC
  "2026-01-01T00:30:00+02:00", // actually 2025-12-31T22:30:00Z!
  "2026-01-01T00:30:00Z", // tied timestamp
  "2026-01-01T00:30:00Z", // duplicate to force deterministic tie-breaks!
  "2026-02-01T05:30:00+05:30", // actually 2026-02-01T00:00:00Z
  "2026-02-01T00:00:00.5Z", // fractional half second
  "2026-02-01T00:00:00.500500Z", // fractional microseconds
  "2026-03-10T14:15:00-07:00", // negative offset
  "2026-03-10T21:15:00Z", // exact same instant as above!
  "2026-04-01T12:00:00+14:00", // extreme positive offset
  "2026-04-01T00:00:00-12:00", // extreme negative offset
] as const;

const ADVERSARIAL_INSTANTS = [
  "2025-12-31T23:30:00Z",
  "2026-01-01T00:30:00+02:00",
  "2026-01-01T00:30:00Z",
  "2026-02-01T05:30:00+05:30",
  "2026-02-01T00:00:00.500Z",
  "2026-02-01T00:00:00.500500Z",
  "2026-03-10T21:15:00Z",
  "2026-04-01T12:00:00+14:00",
  "2026-04-01T00:00:00-12:00",
] as const;

const ADVERSARIAL_TITLES = [
  "Café Éclair 100%_Now!",
  "O'Brien & O’Connor Review",
  "FHIR-I Ballot 4.0.1",
  "Plan, later (v2)",
  "naïve über Ångström",
  "x",
  "ab",
  "Quorum Alpha Checklist",
  "Quorum Beta Minutes",
  "Security   Audit\u00a0Report",
  "LongOverflow " + "w".repeat(520) + " tailmarker",
  "Straße αβγ path\\leaf",
] as const;

const FTS_SNIPPETS = [
  "quorum consensus ballot reconciliation",
  "quorum review agenda minutes",
  "ballot tracker security audit",
  "fhir interoperability connectathon",
  "terminology valueset expansion",
  "consensus resolution deferred",
] as const;

const WORKGROUPS = ["fhir-i", "pa", "sd", "vocab", "wg-" + "z".repeat(520)] as const;
const SPECS = ["core-r4", "us-core", "a|b", "test,1"] as const;

function xhtml(text: string) {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    status: "generated",
    div: `<div xmlns="http://www.w3.org/1999/xhtml"><p>${escaped}</p></div>`,
  };
}

function makeIssueField(name: "workgroup" | "specification", code: string) {
  return {
    url: EXT + "issue-field",
    extension: [
      {
        url: "index",
        valueCoding: {
          system: FIELD_SYS + name,
          code,
        },
      },
    ],
  };
}

export type GeneratedCorpus = {
  rows: SeededRow[];
  actors: Record<string, OracleAccess>;
  ids: {
    trackers: string[];
    meetings: string[];
    collections: string[];
    orgs: string[];
    practitioners: string[];
    groups: string[];
    tasks: string[];
    appointments: string[];
    docRefs: string[];
    questionnaires: string[];
    qrs: string[];
    affiliations: string[];
    communications: string[];
    lists: string[];
  };
};

/** Generate a rich, deterministic, adversarial FHIR R4 corpus across all 11 types + Basic. */
export function generateCorpus(seed = 20261218): GeneratedCorpus {
  const rng = makeRng(seed);
  const rows: SeededRow[] = [];
  const lastUpdatedAt = (i: number) => ADVERSARIAL_INSTANTS[i % ADVERSARIAL_INSTANTS.length];

  // Supporting Basic resources (trackers, meetings, collections)
  const trackers = ["trk-pub", "trk-alpha", "trk-beta", "trk-priv"];
  const trackerScopes = ["public", "space:alpha", "space:beta", "user:alice"];
  for (let i = 0; i < trackers.length; i++) {
    rows.push({
      scope: trackerScopes[i],
      resource: {
        resourceType: "Basic",
        id: trackers[i],
        meta: { lastUpdated: lastUpdatedAt(i) },
        code: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/basic-kind", code: "tracker" }] },
      },
    });
  }

  const meetings = ["mtg-1", "mtg-2"];
  for (let i = 0; i < meetings.length; i++) {
    rows.push({
      scope: i === 0 ? "public" : "space:alpha",
      resource: {
        resourceType: "Basic",
        id: meetings[i],
        meta: { lastUpdated: lastUpdatedAt(i + 1) },
        code: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/basic-kind", code: "meeting" }] },
      },
    });
  }

  const collections = ["col-1", "col-2"];
  for (let i = 0; i < collections.length; i++) {
    rows.push({
      scope: i === 0 ? "public" : "space:alpha",
      resource: {
        resourceType: "Basic",
        id: collections[i],
        meta: { lastUpdated: lastUpdatedAt(i + 2) },
        code: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/basic-kind", code: "collection" }] },
      },
    });
  }

  // 1. Organization (10 resources)
  const orgs: string[] = [];
  const orgNames = [
    "HL7 International",
    "Café Health Systems",
    "O'Brien Diagnostics",
    "100%_Valid Labs",
    "Alpha Consortium",
    "Beta Health",
    "naïve Genomics",
    "Gamma Institute",
    "Delta Secret Org",
    "Authority Internal Org",
  ];
  const orgScopes = ["public", "public", "public", "public", "space:alpha", "space:beta", "public", "space:alpha", "user:alice", "authority"];
  for (let i = 0; i < 10; i++) {
    const id = `org-${String(i).padStart(2, "0")}`;
    orgs.push(id);
    rows.push({
      scope: orgScopes[i],
      resource: {
        resourceType: "Organization",
        id,
        meta: {
          lastUpdated: lastUpdatedAt(i),
          tag: i % 2 === 0 ? [{ system: "urn:tag", code: "partner", display: "Partner Org" }] : undefined,
        },
        active: i === 5 ? undefined : i % 3 !== 0,
        identifier:
          i === 6
            ? undefined
            : [
                {
                  system: i % 2 === 0 ? "urn:oid:org" : undefined,
                  value: i === 4 ? undefined : `ORG-${i}`,
                  type: {
                    coding: [{ system: "urn:id-type", code: "tax", display: "Tax ID" }],
                    text: "Tax Identifier",
                  },
                },
              ],
        type:
          i % 3 === 0
            ? undefined
            : [{ coding: [{ system: "urn:org-type", code: i % 2 === 0 ? "wg" : "vendor", display: "Org Type" }], text: i % 2 === 0 ? "Working Group" : "Vendor" }],
        name: orgNames[i],
        alias: i % 2 === 0 ? [`Alias-${i}`, "Über Alias"] : undefined,
        partOf: i > 0 && i % 3 === 0 ? { reference: `Organization/${orgs[i - 1]}` } : undefined,
        text: xhtml(`Organization ${orgNames[i]} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 2. Practitioner (12 resources)
  const practitioners: string[] = [];
  const families = [
    "O'Brien",
    "Café",
    "Smith",
    "Smythe",
    "Smithson",
    "Patel",
    "Über",
    "O’Connor",
    "García",
    "100%_Name",
    "SecretPerson",
    "AuthPerson",
  ];
  const pracScopes = ["public", "public", "public", "public", "public", "space:alpha", "space:alpha", "space:beta", "public", "user:alice", "user:alice", "authority"];
  for (let i = 0; i < 12; i++) {
    const id = `prac-${String(i).padStart(2, "0")}`;
    practitioners.push(id);
    rows.push({
      scope: pracScopes[i],
      resource: {
        resourceType: "Practitioner",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        active: i === 4 ? undefined : i % 2 === 0,
        identifier:
          i === 7
            ? undefined
            : i === 8
              ? [{ system: "urn:sys-only" }]
              : [
                  {
                    system: i % 3 === 0 ? undefined : "urn:npi",
                    value: `NPI-${i}`,
                    type: {
                      coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "PRN" }],
                      text: "Provider Number",
                    },
                  },
                ],
        name:
          i === 10
            ? undefined
            : [
                {
                  family: families[i],
                  given: i % 2 === 0 ? ["Alice", "Éclair"] : ["Bob"],
                  text: `${i % 2 === 0 ? "Alice" : "Bob"} ${families[i]}`,
                },
              ],
        text: xhtml(`Practitioner ${families[i]} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 3. Group (10 resources)
  const groups: string[] = [];
  const groupScopes = ["public", "public", "public", "space:alpha", "space:alpha", "space:beta", "public", "user:alice", "public", "authority"];
  for (let i = 0; i < 10; i++) {
    const id = `grp-${String(i).padStart(2, "0")}`;
    groups.push(id);
    rows.push({
      scope: groupScopes[i],
      resource: {
        resourceType: "Group",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        type: i % 2 === 0 ? "practitioner" : "person",
        actual: i % 3 !== 0,
        code:
          i === 5
            ? undefined
            : {
                coding: [{ system: "urn:group-code", code: i % 2 === 0 ? "wg" : "committee", display: "Group Kind" }],
                text: i % 2 === 0 ? "Working Group" : "Committee",
              },
        identifier: i % 2 === 0 ? [{ system: "urn:space", value: `SP-${i}` }] : undefined,
        name: `Space ${ADVERSARIAL_TITLES[i % ADVERSARIAL_TITLES.length]}`,
        characteristic:
          i % 2 === 0
            ? [
                {
                  code: { coding: [{ system: "urn:char", code: "visibility" }] },
                  valueCodeableConcept: { coding: [{ system: "urn:vis", code: i % 4 === 0 ? "open" : "closed" }] },
                  exclude: false,
                },
              ]
            : [
                {
                  code: { coding: [{ system: "urn:char", code: "ballot-active" }] },
                  valueBoolean: i % 3 === 1,
                  exclude: false,
                },
              ],
        member:
          i % 3 === 0
            ? undefined
            : [
                { entity: { reference: `Practitioner/${practitioners[i % practitioners.length]}` } },
                { entity: { reference: `${ORACLE_BASE}/Practitioner/${practitioners[(i + 1) % practitioners.length]}` } },
              ],
        extension: [
          ...(i % 2 === 0 ? [{ url: EXT + "space-tracker", valueReference: { reference: `Basic/${trackers[i % trackers.length]}` } }] : []),
          ...(i % 3 !== 0 ? [{ url: EXT + "home-unit", valueReference: { reference: `Organization/${orgs[i % orgs.length]}` } }] : []),
        ].filter(Boolean),
        text: xhtml(`Group ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 4. OrganizationAffiliation (10 resources — Period date!)
  const affiliations: string[] = [];
  const periods = [
    { start: "2025-01-01", end: "2025-06-30" },
    { start: "2025-06-01", end: "2026-03-01" },
    { start: "2026-01-01T00:00:00+02:00" }, // open end!
    { end: "2025-12-31" }, // open start!
    { start: "2024-02-29", end: "2026-02-01T05:30:00+05:30" },
    undefined, // missing period
  ];
  for (let i = 0; i < 10; i++) {
    const id = `aff-${String(i).padStart(2, "0")}`;
    affiliations.push(id);
    const scope = SCOPES[i % SCOPES.length];
    rows.push({
      scope,
      resource: {
        resourceType: "OrganizationAffiliation",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        active: i === 4 ? undefined : i % 2 === 0,
        period: periods[i % periods.length],
        organization: { reference: `Organization/${orgs[i % orgs.length]}` },
        participatingOrganization:
          i === 7 ? undefined : { reference: `Organization/${orgs[(i + 2) % orgs.length]}` },
        code:
          i % 3 === 0
            ? undefined
            : [{ coding: [{ system: "urn:aff-role", code: i % 2 === 0 ? "sponsor" : "co-sponsor" }] }],
        extension:
          i % 2 === 0
            ? [{ url: EXT + "meeting-reference", valueReference: { reference: `Basic/${meetings[i % meetings.length]}` } }]
            : undefined,
        text: xhtml(`Affiliation ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 5. Task (28 resources — exercises task_listing, overflow buckets, multi-trackers, dates, FTS, RLS)
  const tasks: string[] = [];
  const taskStatuses = ["draft", "requested", "in-progress", "on-hold", "completed", "cancelled"] as const;
  const taskPriorities = ["stat", "asap", "urgent", "routine"] as const;
  for (let i = 0; i < 28; i++) {
    const id = `tsk-${String(i).padStart(2, "0")}`;
    tasks.push(id);
    const scope =
      i < 12
        ? "public"
        : i < 18
          ? "space:alpha"
          : i < 22
            ? "space:beta"
            : i < 26
              ? "user:alice"
              : "authority";
    const ext: any[] = [];
    // Trackers: some 0, some 1, some 2 (multi-tracker hits overflow partition in task_listing!), some with base URL or _history/1
    if (i % 7 !== 0) {
      const t1 = trackers[i % trackers.length];
      ext.push({
        url: EXT + "issue-tracker",
        valueReference: {
          reference: i % 5 === 0 ? `${ORACLE_BASE}/Basic/${t1}` : i % 9 === 0 ? `Basic/${t1}/_history/1` : `Basic/${t1}`,
        },
      });
      if (i % 4 === 0) {
        ext.push({
          url: EXT + "issue-tracker",
          valueReference: { reference: `Basic/${trackers[(i + 1) % trackers.length]}` },
        });
      }
    }
    // Space
    if (i % 6 !== 0) {
      ext.push({
        url: EXT + "issue-space",
        valueReference: { reference: `Group/${groups[i % groups.length]}` },
      });
    }
    // Issue fields (workgroup / specification — single, repeated, oversized >512b, escaped comma/pipe)
    if (i % 5 !== 0) {
      ext.push(makeIssueField("workgroup", WORKGROUPS[i % WORKGROUPS.length]));
      if (i % 8 === 0) {
        ext.push(makeIssueField("workgroup", WORKGROUPS[(i + 1) % WORKGROUPS.length]));
      }
    }
    if (i % 4 !== 0) {
      ext.push(makeIssueField("specification", SPECS[i % SPECS.length]));
    }
    // Label
    if (i % 3 === 0) {
      ext.push({
        url: EXT + "label",
        valueCoding: { system: "urn:label", code: i % 6 === 0 ? "triaged" : "blocker", display: "Issue Label" },
      });
    }
    // Rank
    if (i % 4 !== 1) {
      ext.push({ url: EXT + "rank", valueDecimal: [1, 1.5, 2, 2.5, 2.501, 10][i % 6] });
    }
    // Responsible unit
    if (i % 3 === 1) {
      ext.push({ url: EXT + "responsible-unit", valueReference: { reference: `Organization/${orgs[i % orgs.length]}` } });
    }

    const ownerRef =
      i % 5 === 0
        ? undefined
        : i % 11 === 0
          ? { identifier: { system: "urn:npi", value: `NPI-${i % 5}` } } // identifier-only reference!
          : {
              reference:
                i % 7 === 1
                  ? `${ORACLE_BASE}/Practitioner/${practitioners[i % practitioners.length]}`
                  : `Practitioner/${practitioners[i % practitioners.length]}`,
            };

    const desc = i === 13 ? undefined : ADVERSARIAL_TITLES[i % ADVERSARIAL_TITLES.length] + ` #${i}`;
    const wgTag = WORKGROUPS[i % WORKGROUPS.length];
    const narrativeText =
      i % 4 === 0
        ? `Task ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]} marker${i}`
        : `Task ${id} ${desc ?? "untitled"} ${wgTag === WORKGROUPS[0] ? "ballot" : "agenda"}`;

    rows.push({
      scope,
      resource: {
        resourceType: "Task",
        id,
        meta: {
          lastUpdated: lastUpdatedAt(i),
          profile: i % 3 === 0 ? ["https://stoke.exe.xyz/fhir/StructureDefinition/issue|1.0"] : undefined,
          tag: i % 4 === 0 ? [{ system: "urn:tag", code: "priority-watch" }] : undefined,
        },
        identifier:
          i === 2
            ? undefined
            : i === 3
              ? [{ system: "urn:jira" }] // system-only!
              : [
                  {
                    system: i % 3 === 0 ? undefined : "urn:jira",
                    value: `FHIR-${100 + i}`,
                    type: {
                      coding: [{ system: "urn:id-type", code: "ticket" }],
                      text: "Jira Ticket",
                    },
                  },
                ],
        status: taskStatuses[i % taskStatuses.length],
        intent: i % 2 === 0 ? "order" : "plan",
        priority: i % 5 === 2 ? undefined : taskPriorities[i % taskPriorities.length],
        code:
          i === 4
            ? undefined
            : i === 5
              ? { coding: [{ system: "urn:task-code" }] } // system-only coding!
              : {
                  coding: [
                    {
                      system: i % 3 === 0 ? undefined : "urn:task-code",
                      code: ["change-request", "technical-correction", "question"][i % 3],
                      display: ["Change Request", "Technical Correction", "Question"][i % 3],
                    },
                  ],
                  text: i % 2 === 0 ? "Ballot Issue" : "Tracker Item",
                },
        businessStatus:
          i % 4 === 0
            ? undefined
            : i === 6
              ? { coding: [{ system: "urn:biz" }] }
              : {
                  coding: [{ system: "urn:biz", code: ["triage", "ready", "resolved"][i % 3] }],
                },
        statusReason:
          i % 3 === 0
            ? { coding: [{ system: "urn:res", code: i % 6 === 0 ? "persuasive" : "not-persuasive" }] }
            : undefined,
        description: desc,
        authoredOn: i % 6 === 1 ? undefined : ADVERSARIAL_DATES[i % ADVERSARIAL_DATES.length],
        lastModified: i % 7 === 2 ? undefined : ADVERSARIAL_DATES[(i + 3) % ADVERSARIAL_DATES.length],
        executionPeriod: i % 3 === 0 ? periods[i % periods.length] : undefined,
        restriction: i % 4 === 2 ? { period: { end: ADVERSARIAL_DATES[(i + 5) % ADVERSARIAL_DATES.length] } } : undefined,
        owner: ownerRef,
        requester: { reference: `Practitioner/${practitioners[(i + 2) % practitioners.length]}` },
        partOf: i > 0 && i % 5 === 3 ? [{ reference: `Task/${tasks[i - 1]}` }] : undefined,
        for: i % 3 === 0 ? { reference: `Group/${groups[i % groups.length]}` } : undefined,
        note: i % 2 === 0 ? [{ text: `Note for ${id}: ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}` }] : undefined,
        extension: ext.length ? ext : undefined,
        text: i % 5 === 4 ? undefined : xhtml(narrativeText),
      },
    });
  }

  // 6. Appointment (14 resources — instant `date` + appointment_listing!)
  const appointments: string[] = [];
  const apptStatuses = ["proposed", "pending", "booked", "arrived", "fulfilled", "cancelled"] as const;
  for (let i = 0; i < 14; i++) {
    const id = `apt-${String(i).padStart(2, "0")}`;
    appointments.push(id);
    const scope = SCOPES[i % SCOPES.length];
    const start = i === 9 ? undefined : ADVERSARIAL_INSTANTS[i % ADVERSARIAL_INSTANTS.length];
    const end = start
      ? new Date(Date.parse(start) + 3600_000).toISOString()
      : undefined;
    rows.push({
      scope,
      resource: {
        resourceType: "Appointment",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        identifier: i % 2 === 0 ? [{ system: "urn:cal", value: `CAL-${i}` }] : undefined,
        status: apptStatuses[i % apptStatuses.length],
        serviceCategory: [{ coding: [{ system: "urn:svc-cat", code: i % 2 === 0 ? "wgm" : "call" }] }],
        serviceType: [{ coding: [{ system: "urn:svc-type", code: i % 3 === 0 ? "plenary" : "subcommittee" }] }],
        appointmentType: { coding: [{ system: "urn:apt-type", code: i % 2 === 0 ? "regular" : "adhoc" }] },
        start,
        end,
        participant: [
          {
            actor: { reference: `Practitioner/${practitioners[i % practitioners.length]}` },
            status: i % 2 === 0 ? "accepted" : "tentative",
          },
        ],
        supportingInformation: i % 3 === 0 ? [{ reference: `Group/${groups[i % groups.length]}` }] : undefined,
        text: xhtml(`Appointment ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 7. DocumentReference (12 resources — Period `period`, instant `date`, uri `location`, string `description`)
  const docRefs: string[] = [];
  const docStatuses = ["current", "superseded", "entered-in-error"] as const;
  for (let i = 0; i < 12; i++) {
    const id = `doc-${String(i).padStart(2, "0")}`;
    docRefs.push(id);
    const scope = SCOPES[i % SCOPES.length];
    rows.push({
      scope,
      resource: {
        resourceType: "DocumentReference",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        masterIdentifier: i % 3 === 0 ? { system: "urn:doc-master", value: `M-${i}` } : undefined,
        identifier: [{ system: "urn:doc", value: `D-${i}` }],
        status: docStatuses[i % docStatuses.length],
        type: { coding: [{ system: "http://loinc.org", code: i % 2 === 0 ? "11506-3" : "34133-9", display: "Clinical Note" }], text: "Doc Type" },
        category: [{ coding: [{ system: "urn:doc-cat", code: i % 2 === 0 ? "minutes" : "spec" }] }],
        subject: i % 2 === 0 ? { reference: `Group/${groups[i % groups.length]}` } : { reference: `Practitioner/${practitioners[i % practitioners.length]}` },
        date: i === 5 ? undefined : ADVERSARIAL_INSTANTS[i % ADVERSARIAL_INSTANTS.length],
        author: [{ reference: `Practitioner/${practitioners[i % practitioners.length]}` }],
        description: i === 6 ? undefined : ADVERSARIAL_TITLES[i % ADVERSARIAL_TITLES.length],
        securityLabel: i % 3 === 0 ? [{ coding: [{ system: "urn:sec", code: "R" }] }] : undefined,
        relatesTo: i > 0 && i % 4 === 0 ? [{ code: "replaces", target: { reference: `DocumentReference/${docRefs[i - 1]}` } }] : undefined,
        content: [
          {
            attachment: {
              contentType: i % 2 === 0 ? "text/markdown" : "application/pdf",
              url: `https://docs.example.org/wg/${i % 3}/doc-${i}`,
            },
            format: { system: "urn:fmt", code: i % 2 === 0 ? "md" : "pdf" },
          },
        ],
        context: {
          period: periods[i % periods.length],
          related: i % 2 === 0 ? [{ reference: `Task/${tasks[i % tasks.length]}` }] : undefined,
        },
        text: xhtml(`DocumentReference ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 8. Questionnaire (10 resources — canonical definition `url` + `version`, `title` trigram, `effective` Period)
  const questionnaires: string[] = [];
  const qStatuses = ["draft", "active", "retired"] as const;
  const qUrls = [
    "https://forms.example.org/Questionnaire/intake",
    "https://forms.example.org/Questionnaire/intake/sub",
    "https://forms.example.org/Questionnaire/poll",
  ];
  for (let i = 0; i < 10; i++) {
    const id = `q-${String(i).padStart(2, "0")}`;
    questionnaires.push(id);
    const scope = SCOPES[i % SCOPES.length];
    rows.push({
      scope,
      resource: {
        resourceType: "Questionnaire",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        url: qUrls[i % qUrls.length],
        version: `${1 + (i % 3)}.${i % 2}`,
        name: `Form_${i}`,
        title: i === 5 ? undefined : ADVERSARIAL_TITLES[i % ADVERSARIAL_TITLES.length],
        status: qStatuses[i % qStatuses.length],
        date: i === 6 ? undefined : ADVERSARIAL_DATES[i % ADVERSARIAL_DATES.length],
        publisher: i % 2 === 0 ? "HL7 Café" : "Stoke Team",
        description: `Description for ${id}: ${ADVERSARIAL_TITLES[(i + 2) % ADVERSARIAL_TITLES.length]}`,
        effectivePeriod: periods[i % periods.length],
        identifier: [{ system: "urn:form", value: `F-${i}` }],
        useContext:
          i % 2 === 0
            ? [{ code: { system: "urn:uc", code: "space" }, valueReference: { reference: `Group/${groups[i % groups.length]}` } }]
            : undefined,
        item: [{ linkId: "q1", text: "Question 1", type: "string", code: [{ system: "urn:qitem", code: i % 2 === 0 ? "vote" : "comment" }] }],
        extension: [
          ...(i % 2 === 0 ? [{ url: EXT + "meeting-reference", valueReference: { reference: `Basic/${meetings[i % meetings.length]}` } }] : []),
          ...(i % 3 === 0 ? [{ url: EXT + "meeting-poll-subject", valueReference: { reference: `Appointment/${appointments[i % appointments.length]}` } }] : []),
        ],
        text: xhtml(`Questionnaire ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 9. QuestionnaireResponse (12 resources — canonical ref `questionnaire`, `authored` date, owner_task via subject=Task/...)
  const qrs: string[] = [];
  const qrStatuses = ["in-progress", "completed", "amended"] as const;
  for (let i = 0; i < 12; i++) {
    const id = `qr-${String(i).padStart(2, "0")}`;
    qrs.push(id);
    // Align some QRs with same-scope Tasks so ownerTask/issuesOnly RLS gets thoroughly exercised!
    const linkedTaskIdx = i < 6 ? i : 12 + (i % 6); // 0..5 public, 12..17 space:alpha
    const taskScope = linkedTaskIdx < 12 ? "public" : "space:alpha";
    const scope = i === 10 ? "user:alice" : i === 11 ? "authority" : taskScope;
    const qBase = qUrls[i % qUrls.length];
    const qVer = `${1 + (i % 3)}.${i % 2}`;
    rows.push({
      scope,
      resource: {
        resourceType: "QuestionnaireResponse",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        identifier: { system: "urn:qr", value: `QR-${i}` },
        questionnaire: i % 3 === 0 ? qBase : `${qBase}|${qVer}`,
        status: qrStatuses[i % qrStatuses.length],
        subject: { reference: `Task/${tasks[linkedTaskIdx]}` },
        authored: i === 7 ? undefined : ADVERSARIAL_DATES[i % ADVERSARIAL_DATES.length],
        author: { reference: `Practitioner/${practitioners[i % practitioners.length]}` },
        source: { reference: `Practitioner/${practitioners[(i + 1) % practitioners.length]}` },
        extension: [
          ...(i % 2 === 0 ? [{ url: EXT + "form-collection", valueReference: { reference: `Basic/${collections[i % collections.length]}` } }] : []),
          ...(i % 3 === 0
            ? [{ url: EXT + "transition-record", extension: [{ url: "code", valueCode: i % 6 === 0 ? "submit" : "approve" }] }]
            : []),
        ],
        text: xhtml(`QuestionnaireResponse ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 10. Communication (16 resources — FTS `_content`/`payload-text`/`_text`, multi-payload, `sent`, owner_task via partOf=Task/...)
  const communications: string[] = [];
  const commStatuses = ["preparation", "in-progress", "completed", "stopped"] as const;
  for (let i = 0; i < 16; i++) {
    const id = `com-${String(i).padStart(2, "0")}`;
    communications.push(id);
    const linkedTaskIdx = i < 8 ? i : i < 12 ? 12 + (i % 4) : 18 + (i % 4);
    const scope =
      i === 14
        ? "user:alice"
        : i === 15
          ? "authority"
          : linkedTaskIdx < 12
            ? "public"
            : linkedTaskIdx < 18
              ? "space:alpha"
              : "space:beta";
    rows.push({
      scope,
      resource: {
        resourceType: "Communication",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        identifier: [{ system: "urn:com", value: `COM-${i}` }],
        instantiatesUri: i % 2 === 0 ? [`https://chat.example.org/channel/${i % 3}`] : undefined,
        partOf: [{ reference: `Task/${tasks[linkedTaskIdx]}` }],
        status: commStatuses[i % commStatuses.length],
        category: [{ coding: [{ system: "urn:com-cat", code: i % 2 === 0 ? "comment" : "decision" }] }],
        medium: [{ coding: [{ system: "urn:medium", code: i % 2 === 0 ? "web" : "zulip" }] }],
        subject: { reference: `Group/${groups[i % groups.length]}` },
        about: i % 3 === 0 ? [{ reference: `Appointment/${appointments[i % appointments.length]}` }] : undefined,
        sent: i === 9 ? undefined : ADVERSARIAL_DATES[i % ADVERSARIAL_DATES.length],
        received: i % 2 === 0 ? ADVERSARIAL_DATES[(i + 2) % ADVERSARIAL_DATES.length] : undefined,
        sender: { reference: `Practitioner/${practitioners[i % practitioners.length]}` },
        recipient: [
          { reference: `Practitioner/${practitioners[(i + 1) % practitioners.length]}` },
          ...(i % 3 === 0 ? [{ reference: `Group/${groups[i % groups.length]}` }] : []),
        ],
        // Two separate payloads so phrase "quorum agenda" across payload boundary MUST NOT match!
        payload:
          i % 4 === 0
            ? [{ contentString: "quorum" }, { contentString: "agenda" }]
            : [{ contentString: `Comment ${id}: ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}` }],
        text: xhtml(`Communication ${id} ${FTS_SNIPPETS[(i + 1) % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // 11. List (12 resources — `title` trigram, `date`, `notes`, `item`, `status`, `code`)
  const lists: string[] = [];
  const listStatuses = ["current", "retired", "entered-in-error"] as const;
  for (let i = 0; i < 12; i++) {
    const id = `lst-${String(i).padStart(2, "0")}`;
    lists.push(id);
    const scope = SCOPES[i % SCOPES.length];
    const hasEntries = i % 4 !== 0;
    rows.push({
      scope,
      resource: {
        resourceType: "List",
        id,
        meta: { lastUpdated: lastUpdatedAt(i) },
        identifier: [{ system: "urn:list", value: `LST-${i}` }],
        status: listStatuses[i % listStatuses.length],
        mode: "working",
        title: i === 5 ? undefined : ADVERSARIAL_TITLES[i % ADVERSARIAL_TITLES.length],
        code: { coding: [{ system: "urn:list-code", code: i % 2 === 0 ? "agenda" : "watchlist" }] },
        subject: { reference: `Group/${groups[i % groups.length]}` },
        date: i === 6 ? undefined : ADVERSARIAL_DATES[i % ADVERSARIAL_DATES.length],
        source: { reference: `Practitioner/${practitioners[i % practitioners.length]}` },
        note: i % 2 === 0 ? [{ text: `List note: ${ADVERSARIAL_TITLES[(i + 1) % ADVERSARIAL_TITLES.length]}` }] : undefined,
        entry: hasEntries
          ? [
              { item: { reference: `Task/${tasks[i % tasks.length]}` } },
              { item: { reference: `Appointment/${appointments[i % appointments.length]}` } },
            ]
          : undefined,
        emptyReason: !hasEntries ? { coding: [{ system: "urn:empty", code: "nilknown" }] } : undefined,
        text: xhtml(`List ${id} ${FTS_SNIPPETS[i % FTS_SNIPPETS.length]}`),
      },
    });
  }

  // Extra randomized fuzz records across several types (using rng) to broaden value space
  for (let k = 0; k < 8; k++) {
    const id = `tsk-rz-${k}`;
    tasks.push(id);
    const scope = rng.pick(["public", "space:alpha", "space:beta", "user:alice"]);
    rows.push({
      scope,
      resource: {
        resourceType: "Task",
        id,
        meta: { lastUpdated: rng.pick(ADVERSARIAL_INSTANTS) },
        status: rng.pick(taskStatuses),
        intent: "order",
        priority: rng.chance(0.8) ? rng.pick(taskPriorities) : undefined,
        description: rng.chance(0.85) ? `${rng.pick(ADVERSARIAL_TITLES)} rnd-${k}` : undefined,
        authoredOn: rng.chance(0.8) ? rng.pick(ADVERSARIAL_DATES) : undefined,
        lastModified: rng.chance(0.8) ? rng.pick(ADVERSARIAL_DATES) : undefined,
        owner: rng.chance(0.75) ? { reference: `Practitioner/${rng.pick(practitioners)}` } : undefined,
        extension: [
          { url: EXT + "issue-tracker", valueReference: { reference: `Basic/${rng.pick(trackers)}` } },
          { url: EXT + "issue-space", valueReference: { reference: `Group/${rng.pick(groups)}` } },
          makeIssueField("workgroup", rng.pick(WORKGROUPS)),
        ],
        text: xhtml(`Random task ${id} ${rng.pick(FTS_SNIPPETS)}`),
      },
    });
  }

  // Dedicated adversarial Tasks for text-only CodeableConcept, multi-coding/multi-identifier,
  // and unreferenced lifecycle mutation (update -> delete -> recreate).
  rows.push(
    {
      scope: "public",
      resource: {
        resourceType: "Task",
        id: "tsk-textonly",
        meta: { lastUpdated: "2026-03-01T00:00:00Z" },
        status: "requested",
        intent: "order",
        code: { text: "Text-Only Code Without Coding" },
        businessStatus: { text: "Text-Only BizStatus" },
        identifier: [
          { system: "urn:jira", value: "FHIR-999" },
          { system: "urn:alt", value: "ALT-001" },
        ],
        description: "TextOnly Edge Case",
        lastModified: "2026-03-01T00:00:00Z",
        authoredOn: "2025",
        restriction: { period: { end: "2026-06" } },
        text: xhtml("TextOnly task edge case"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Task",
        id: "tsk-multicode",
        meta: { lastUpdated: "2026-03-02T00:00:00Z" },
        status: "in-progress",
        intent: "order",
        code: {
          coding: [
            { system: "urn:task-code", code: "alpha-code" },
            { system: "urn:task-code", code: "zeta-code" },
          ],
        },
        businessStatus: {
          coding: [
            { system: "urn:biz", code: "triage" },
            { system: "urn:biz" }, // mixed coding + system-only
          ],
        },
        description: "MultiCode & Backslash a\\b!",
        lastModified: "2026-03-02T00:00:00Z",
        extension: [
          { url: EXT + "issue-tracker", valueReference: { reference: "Basic/trk-pub" } },
          { url: EXT + "issue-space", valueReference: { reference: "Group/grp-01/_history/1" } },
        ],
        text: xhtml("MultiCode task with alpha and zeta"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Task",
        id: "tsk-life",
        meta: { lastUpdated: "2026-03-03T00:00:00Z" },
        status: "requested",
        intent: "order",
        description: "Lifecycle Original Task",
        lastModified: "2026-03-03T00:00:00Z",
        authoredOn: "2026-03-03T00:00:00Z",
        extension: [
          { url: EXT + "issue-tracker", valueReference: { reference: "Basic/trk-pub" } },
          makeIssueField("workgroup", "fhir-i"),
        ],
        text: xhtml("Lifecycle original task narrative"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Appointment",
        id: "apt-life",
        meta: { lastUpdated: "2026-03-03T00:00:00Z" },
        status: "booked",
        start: "2026-03-05T10:00:00Z",
        end: "2026-03-05T11:00:00Z",
        participant: [{ actor: { reference: "Practitioner/prac-00" }, status: "accepted" }],
        text: xhtml("Lifecycle original appointment"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "List",
        id: "lst-life",
        meta: { lastUpdated: "2026-03-03T00:00:00Z" },
        status: "current",
        mode: "working",
        title: "Lifecycle Original List",
        date: "2026-03-03T00:00:00Z",
        text: xhtml("Lifecycle original list"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Questionnaire",
        id: "q-life",
        meta: { lastUpdated: "2026-03-03T00:00:00Z" },
        url: "https://forms.example.org/Questionnaire/lifecycle",
        version: "1.0",
        status: "active",
        title: "Lifecycle Original Questionnaire",
        date: "2026-03-03T00:00:00Z",
        text: xhtml("Lifecycle original questionnaire"),
      },
    },
    {
      scope: "space:alpha",
      resource: {
        resourceType: "Task",
        id: "tsk-alpha-life",
        meta: { lastUpdated: "2026-03-04T00:00:00Z" },
        status: "requested",
        intent: "order",
        description: "Alpha Lifecycle Task",
        lastModified: "2026-03-04T00:00:00Z",
        text: xhtml("Alpha lifecycle task"),
      },
    },
    {
      scope: "space:alpha",
      resource: {
        resourceType: "Communication",
        id: "com-alpha-life",
        meta: { lastUpdated: "2026-03-04T00:00:00Z" },
        status: "completed",
        partOf: [{ reference: "Task/tsk-alpha-life" }],
        sent: "2026-03-04T01:00:00Z",
        sender: { reference: "Practitioner/prac-05" },
        payload: [{ contentString: "Alpha lifecycle comment" }],
        text: xhtml("Alpha lifecycle comment"),
      },
    },
  );
  tasks.push("tsk-textonly", "tsk-multicode", "tsk-life", "tsk-alpha-life");
  appointments.push("apt-life");
  lists.push("lst-life");
  questionnaires.push("q-life");
  communications.push("com-alpha-life");

  const actors: Record<string, OracleAccess> = {
    publicOnly: { actor: "anon", scopes: ["public"], epoch: "1" },
    memberAlpha: { actor: "alpha-member", scopes: ["public", "space:alpha"], epoch: "1" },
    privateAlice: { actor: "alice", scopes: ["public", "space:alpha", "user:alice"], epoch: "1" },
    delegatedOnly: {
      actor: "delegated",
      scopes: ["public", "space:alpha"],
      only: ["Task/tsk-12", "Task/tsk-14", "Communication/com-08", "QuestionnaireResponse/qr-06", "Practitioner/prac-05"],
      epoch: "1",
    },
    ownerTaskAlpha: {
      actor: "task-token",
      scopes: ["public", "space:alpha"],
      ownerTask: "Task/tsk-12",
      epoch: "1",
    },
    issuesOnlyAlpha: {
      actor: "issues-only",
      scopes: ["public", "space:alpha", "user:alice"],
      issuesOnly: true,
      epoch: "1",
    },
    authorityEscalationAttempt: {
      actor: "sneaky",
      scopes: ["public", "authority"],
      epoch: "1",
    },
  };

  function pruneEmpty(v: any): any {
    if (Array.isArray(v)) {
      const arr = v.map(pruneEmpty).filter((x) => x !== undefined);
      return arr.length ? arr : undefined;
    }
    if (v && typeof v === "object") {
      const out: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) {
        const cleaned = pruneEmpty(val);
        if (cleaned !== undefined) out[k] = cleaned;
      }
      return Object.keys(out).length ? out : undefined;
    }
    return v;
  }

  const cleanRows = rows.map((row) => ({
    scope: row.scope,
    resource: pruneEmpty(row.resource),
  }));

  return {
    rows: cleanRows,
    actors,
    ids: {
      trackers,
      meetings,
      collections,
      orgs,
      practitioners,
      groups,
      tasks,
      appointments,
      docRefs,
      questionnaires,
      qrs,
      affiliations,
      communications,
      lists,
    },
  };
}
