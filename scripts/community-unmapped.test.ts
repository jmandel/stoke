import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { CS_ISSUE_TYPE, CS_STATE, EXT, fieldExtension, SYS_ISSUE_KEY } from "../src/model";
import { classify } from "./community-unmapped";

const uid = "4d824258-761a-4383-93f9-0992f3e6c490",
  key = "Task/" + uid;
const actor = "Practitioner/load-reader-3";
const summary = "Example feedback",
  body = "A sample  &  some details";
const head = (r: any) => ({
  key: r.resourceType + "/" + r.id,
  version: 1,
  scope: "public",
  body: JSON.stringify(r),
});
const link = (url: string, reference: string) => ({ url, valueReference: { reference } });
function fixture() {
  const source = {
    resourceType: "Task",
    id: "jira-fhir-9",
    description: summary,
    text: { div: "<div>" + summary + "<p>A sample &amp; some details</p></div>" },
  };
  const task: any = {
    resourceType: "Task",
    id: uid,
    meta: { versionId: "1", lastUpdated: "2026-12-15T12:34:56Z" },
    identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-101" }],
    intent: "order",
    status: "requested",
    priority: "urgent",
    code: { coding: [{ system: CS_ISSUE_TYPE, code: "change-request", display: "Change Request" }] },
    businessStatus: { coding: [{ system: CS_STATE, code: "submitted", display: "Submitted" }], text: "Submitted" },
    description: summary,
    note: [{ text: body }],
    requester: { reference: actor },
    authoredOn: "2026-12-15T12:34:56Z",
    executionPeriod: { start: "2026-12-15T12:34:56Z" },
    lastModified: "2026-12-15T12:34:56Z",
    text: source.text,
    extension: [
      link(EXT.issueTracker, "Basic/tracker-fhir"),
      link(EXT.issueSpace, "Group/cf-fmg"),
      fieldExtension({ key: "workgroup", type: "choice" }, "Biomedical Research & Regulation"),
      fieldExtension({ key: "specification", type: "choice" }, "Concurrent creation test"),
      link(EXT.involved, actor),
      link(EXT.modifiedBy, actor),
    ],
  };
  const mapping = { subject: "Task/jira-fhir-101", key: "FHIR-101", jiraId: "20202" };
  const activity = [
    head({ resourceType: "Practitioner", id: "load-reader-3", active: true }),
    head({ resourceType: "Task", id: uid, requester: task.requester }),
  ];
  const extra: ReturnType<typeof head>[] = [];
  const read = (hash?: string) =>
    classify({
      heads: () => [head(source), head(task), ...extra],
      mappings: [mapping],
      activity,
      conflicts: [{ key, reason: "unmapped-without-jira-identifier" }],
      outside: [{ subject: mapping.subject }],
      receipts: [
        {
          key,
          version: 1,
          scope: "public",
          sha256: hash ?? createHash("sha256").update(JSON.stringify(task)).digest("hex"),
        },
      ],
    });
  return { source, task, mapping, activity, extra, read };
}
test("an exact sampled write flags a collision without adopting the Jira identity or exposing text", () => {
  const f = fixture();
  const result = f.read();
  expect(result.rows[0]).toMatchObject({
    key,
    classification: "capacity-write",
    activityCorroborated: true,
    matchedSamples: ["Task/jira-fhir-9"],
    numberCollision: f.mapping,
  });
  expect(result.summary).toMatchObject({ held: 1, capacityWrites: 1, unresolved: 0, affectedOutsideSubjects: 1 });
  expect(JSON.stringify(result)).not.toContain(summary);
  f.activity.pop();
  expect(f.read().rows[0]).toMatchObject({ classification: "capacity-write", activityCorroborated: false });
});
test("identity, actor, payload or reference deviations keep the Task unresolved", () => {
  const changes: Array<(f: ReturnType<typeof fixture>) => unknown> = [
    (f) => f.task.identifier.push({ system: "other", value: "test" }),
    (f) => (f.task.requester.reference = "Practitioner/real"),
    (f) => f.activity.pop() && f.activity.pop(),
    (f) =>
      (f.activity[1] = head({ resourceType: "Task", id: uid, requester: { reference: "Practitioner/other" } })),
    (f) => f.task.extension.pop(),
    (f) => (f.task.owner = { reference: actor }),
    (f) => (f.task.meta.security = [{ code: "restricted" }]),
    (f) => (f.task.note[0].text += " edited"),
    (f) => f.extra.push(head({ ...f.source, id: "jira-fhir-10" })),
    (f) => f.extra.push(head({ resourceType: "Task", id: "other", partOf: [{ reference: key + "/_history/1" }] })),
  ];
  for (const change of changes) {
    const f = fixture();
    change(f);
    expect(f.read().summary.unresolved).toBe(1);
  }
});
test("reject a stale held body, conflicting resource identity or a nonpublic input", () => {
  const f = fixture();
  expect(() => f.read("bad")).toThrow();
  f.mapping.subject = key;
  expect(() => f.read()).toThrow();
  f.mapping.subject = "Task/jira-fhir-101";
  f.activity[0].scope = "private";
  expect(() => f.read()).toThrow();
});
