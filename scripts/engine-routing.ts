// Synthetic rehearsal only. The two chairs have no membership in either home.
import { FHIR_FEEDBACK_ACTIONS as decisions } from "../src/workflow/hl7";
import { decisionPolicy, reassignmentPolicy, verifiedChair } from "../src/community/authority";
import { pageComposition } from "../src/wiki/model";
import { authorityScope, policyResource } from "../src/engine/access";
import { checkCommunityIssue } from "../src/engine/validation/community";
import { COMMUNITY, EXT, NS, spaceToGroup, basicToTracker, trackerToBasic } from "../src/model";

export function reviewReaders(readers: string[]) {
  return {
    resourceType: "Group", id: "review-readers", type: "practitioner", active: true, actual: true,
    member: readers.map(id => ({ entity: { reference: "Practitioner/" + id } })),
  };
}

export function seedRouting(records: { scope: string; resource: any }[], protectedJourney = false, triage = false,
  grantRecords = records) {
  const find = (kind: string, id: string) =>
    records.find((r) => r.resource.resourceType === kind && r.resource.id === id)!.resource;
  const scope = "review";
  if (protectedJourney) {
    // The tracker and both issues share their audience. Neither official
    // home owns the tracker, and both remain independently readable.
    const community = find("Group", "community");
    community.extension = community.extension.filter(
      (e: any) => e.valueReference?.reference !== "Basic/tracker-fhir"
    );
    for (const record of records)
      if (["Basic/tracker-fhir", "Task/feedback", "Task/work-fhir-2"].includes(
        record.resource.resourceType + "/" + record.resource.id
      )) record.scope = scope;
    records.push({
      scope: authorityScope,
      resource: reviewReaders(["drew", "sam"]),
    }, {
      scope: "public",
      resource: pageComposition({
        id: "review-minutes", space: "pc", author: "drew", parent: "home-pc",
        title: "Patient Care meeting minutes", date: "2026-11-02T09:00:00Z",
        sections: [{ markdown: "The group discussed the open review queue." }],
      }),
    }, {
      scope: authorityScope,
      resource: policyResource({
        id: "review-access", scope, root: "Basic/tracker-fhir",
        readers: [{ kind: "group", reference: "Group/review-readers" }],
        managers: ["Practitioner/steward"],
      }),
    });
  }
  function assign(task: any, unit: string) {
    task.extension = task.extension.filter(
      (e: any) =>
        e.url !== EXT.issueSpace &&
        !(e.url === EXT.issueField &&
          e.extension.some((p: any) => p.url === "key" && p.valueCode === "workgroup"))
    );
    task.extension.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/" + unit } });
    checkCommunityIssue(task);
  }
  const task = find("Task", "work-fhir-2");
  assign(task, "pc");
  if (protectedJourney) {
    // A public unit can have a restricted home. Its public issues must
    // carry no reference to the panel. The home also serves another tracker.
    const panel = find("Group", "panel");
    panel.extension = [...(panel.extension ?? []), {
      url: COMMUNITY.homeUnit, valueReference: { reference: "Organization/quality" },
    }];
    const tracker = basicToTracker(find("Basic", "tracker-fhir"));
    records.push(
      { scope: "public", resource: { resourceType: "Organization", id: "quality", active: true, name: "Quality Council" } },
      { scope: "public", resource: trackerToBasic({ ...tracker, id: "tracker-gen", key: "GEN", name: "General", counter: 7 }) }
    );
    for (let i = 1; i <= 7; i++) {
      const example = structuredClone(find("Task", "feedback"));
      example.id = "general-" + i;
      example.identifier[0].value = "GEN-" + i;
      example.description = "Review general feedback " + i;
      example.extension.find((e: any) => e.url === EXT.issueTracker).valueReference.reference = "Basic/tracker-gen";
      assign(example, "quality");
      records.push({scope:"public", resource: example});
    }
    for (const id of ["work-cda-1", "work-cda-2"]) assign(find("Task", id), "quality");
  }
  for (const [actor, id, name] of [
    ["drew", "pc", "Patient Care"],
    ["sam", "oo", "Orders & Observations"],
  ]) {
    find("Practitioner", actor).active = true;
    const organization = { resourceType: "Organization", id, active: true, name };
    const home = spaceToGroup({
      id,
      key: id.toUpperCase(),
      name,
      homeUnit: id,
      description: "",
      color: "#114477",
      members: [],
      trackers: [],
    });
    if (protectedJourney) records.push({
      scope,
      resource: {
        resourceType: "PractitionerRole", id: "reported-" + id,
        meta: { tag: [{ system: NS + "/CodeSystem/community-source", code: "directory-reported" }] },
        practitioner: { reference: "Practitioner/" + actor },
        organization: { reference: "Organization/" + id },
        code: [{ text: "Co-chair" }],
        period: { start: "2020-01-01", end: "2099-12" },
      },
    });
    // Optional empty arrays are omitted on the wire.
    delete home.member;
    records.push(
      { scope: "public", resource: organization },
      { scope: "public", resource: home },
      {
        scope: "public",
        resource: pageComposition({
          id: "home-" + id,
          space: id,
          author: actor,
          title: name + " home",
          home: true,
          date: "2026-11-01T09:00:00Z",
          sections: [{ markdown: "Working documents for " + name + "." }],
        }),
      },
    );
    grantRecords.push(
      {
        scope: authorityScope,
        resource: verifiedChair({
          id: "chair-" + id,
          unit: "Organization/" + id,
          practitioner: "Practitioner/" + actor,
          start: "2000-01-01",
          end: "2099-12-31",
        }),
      }
    );
  }
  const board = { tracker: "Basic/tracker-fhir", eligible: ["Organization/pc", "Organization/oo"] };
  for (const action of decisions) {
    if (action === "provide-input") continue;
    grantRecords.push({ scope: authorityScope, resource: decisionPolicy({ id: action + "-fhir", action, ...board }) });
  }
  grantRecords.push({
    scope: authorityScope,
    resource: decisionPolicy({ id: "answer-fhir", action: "provide-input", allowAssignee: true, ...board }),
  }, {
    scope: authorityScope,
    resource: reassignmentPolicy({
      id: "route-fhir",
      tracker: "Basic/tracker-fhir",
      eligible: ["Organization/pc", "Organization/oo"],
      mode: triage ? "any-eligible-chair" : "assigned-unit",
      triage,
    }),
  });
}
