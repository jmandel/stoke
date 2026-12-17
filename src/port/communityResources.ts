// Offline rehearsal of public heads and separately protected new homes. These candidate bodies are never sent to a server.
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { CAT_EXT_GROUP, importSourceExt, importSourceOf } from "../connectathon/model";
import { checkCommunityIssue, checkCommunitySpace, InvalidPlacement } from "../engine/validation/community";
import { parseResource, serializeResource, subsettedTag, validateResource } from "../engine/wire";
import {
  CS_KIND,
  CS_RESOLUTION,
  CS_STATE,
  EXT,
  COMMUNITY,
  SYS_ISSUE_KEY,
  SYS_SOURCE,
  SYS_SPACE_KEY,
  SYS_TRACKER_KEY,
  basicToFieldSet,
  fieldExtension,
  fieldKey,
  fieldSetToBasic,
} from "../model";
import { FHIR_RESOLUTIONS, FHIR_STATES, finalFeedbackDisposition } from "../workflow/hl7";
import { JIRA, MIRROR_VERSION, fhirTime } from "../workflow/replay";
import { WORK_GROUPS } from "../workgroups";
import { type Review, type inventory, prepareUnits } from "./communityOrganizations";
import { importedSpaceKey } from "./confluenceRefresh";
import { jiraSpaceLookup } from "./jiraSpaces";

type Source = ReturnType<typeof inventory>;
export type Mapping = ReturnType<ReturnType<typeof prepareUnits>["issue"]>;
export type Head = { key: string; version: number; scope: string; body: string };
type Receipt = { key: string; version: number; scope: string; sha256: string };
type Candidate = {
  contract: string;
  key: string;
  body: string;
  before?: Receipt;
  scope?: string;
  jiraId?: string;
  removed?: unknown[];
};
// Each new home has a separate audience with no implicit members. No
// contents, account lists or access policies are inferred from Jira.
export const newHomeScope = (id: string) => "home-" + id;
type Conflict = { key: string; reason: string };

// Only for a separate review of the existing snapshot. A candidate here
// cannot replace a hold in the current conversion or advance a Jira stamp.
export type EarlierPlacements = {
  rows: ReadonlyMap<string, Mapping>;
  // Only the dependent replay checks and applies an actual source reassignment.
  reviewTransfers?: boolean;
  candidate: (row: Candidate, earlier: Mapping, current: Mapping) => void;
};

const extensions = (resource: any, url: string): any[] =>
  resource.extension?.filter((e: any) => e.url === url) ?? [];
const identifiers = (resource: any, system: string): string[] =>
  resource.identifier?.filter((i: any) => i.system === system).map((i: any) => i.value) ?? [];

// Mirror the Task conversion in the shared field set. Keep the original
// definition for Jira replay and preserve unrelated extensions on its successor.
export function communityFieldSet(source: any) {
  if (source.resourceType !== "Basic" ||
      !source.code?.coding?.some((c: any) => c.system === CS_KIND && c.code === "field-set")) return;
  const fields = source.extension ?? [];
  const kept = fields.filter((e: any) => e.url !== EXT.fieldSetField ||
    fieldKey(extensions(e, "key")[0].valueCode) !== "workgroup");
  if (kept.length === fields.length) return;
  const extension = kept.map((e: any) => e.url === EXT.fieldSetDescription
    ? { ...e, valueMarkdown: e.valueMarkdown.replace("Work Group, Specification", "Specification") } : e);
  const next = { ...source, extension };
  return { ...next, text: fieldSetToBasic(basicToFieldSet(next)).text };
}

function imported(r: any, url: string, title: string, note: string, lastEdited?: string) {
  const imported = importSourceOf(r)?.imported;
  return (
    !!imported &&
    same(extensions(r, CAT_EXT_GROUP.importSource), [
      importSourceExt({ url, title, note, lastEdited, imported }),
    ])
  );
}

// Inputs include all visible Groups, Organizations and trackers alongside the selected Tasks.
// Keep the original version as a precondition. No synthetic revision, timestamp or provenance.
export function shadowResources(source: Source, review: Review, heads: Head[], mappings: Iterable<Mapping>) {
  const proposals: Candidate[] = [];
  const conflicts: Conflict[] = [];
  const inputs = stageResources(source, review, () => heads, mappings, {
    propose: row => proposals.push(row),
    hold: row => conflicts.push(row),
  });
  return { proposals, conflicts, inputs: [...inputs] };
}

const hash = (body: string) => createHash("sha256").update(body).digest("hex");

// Pass one proves identifier uniqueness across the entire input. Re-read each
// Task for conversion rather than retaining all FHIR bodies. A changed input
// invalidates the entire staging directory, including already written rows.
export function stageResources(
  source: Source, review: Review, snapshot: () => Iterable<Head>, mappings: Iterable<Mapping>,
  output: {
    propose: (row: Candidate) => void;
    hold: (row: Conflict) => void;
    outsideSnapshot?: (subject: string, row: Mapping, reason?: string) => void;
    earlier?: EarlierPlacements;
  },
  // A supplemental home can establish a new unit link. It was absent
  // when Jira was imported and cannot explain the old placement.
  additionalHomes: readonly Head[] = []
) {
  const plan = prepareUnits(source, review);
  const byKey = new Map<string, any>();
  const receipts = new Map<string, Receipt>();
  const counts = new Map<string, number>();
  const countKey = (system: string, value: string) => system + "|" + value.toUpperCase();
  if (additionalHomes.length > review.units.length ||
      additionalHomes.some(h => typeof h?.key !== "string" || !h.key.startsWith("Group/") ||
        !plan.homes.some(home => home.subject === h.key)))
    throw Error("Expected only reviewed supplemental home Groups");
  const supplemental = new Set(additionalHomes.map(h => h.key));
  function* allHeads() {
    yield* snapshot();
    yield* additionalHomes;
  }
  for (const { key, scope, version, body } of allHeads()) {
    const r = parseResource(body);
    validateResource(r);
    if (
      scope !== "public" ||
      receipts.has(key) ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      r.meta?.versionId !== String(version) ||
      !r.id ||
      key !== r.resourceType + "/" + r.id ||
      !["Task", "Organization", "Basic", "Group"].includes(r.resourceType)
    )
      throw Error("Expected unique, version-matched public heads");
    // Even unmodified heads contribute to identity and routing checks. Like
    // taskToIssue, treat an unqualified SUBSETTED marker as incomplete too.
    if (r.implicitRules || r._implicitRules || r.meta.tag?.some((tag: any) => tag.code === subsettedTag.code))
      throw Error("Expected unique, complete public heads without implicit rules");
    if (r.resourceType !== "Task") byKey.set(key, r);
    receipts.set(key, { key, scope, version, sha256: hash(body) });
    for (const system of [SYS_SPACE_KEY, SYS_TRACKER_KEY, SYS_ISSUE_KEY, SYS_SOURCE])
      for (const value of identifiers(r, system)) {
        const k = countKey(system, value);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
  }
  function unique(r: any, system: string, value: string) {
    return same(identifiers(r, system), [value]) && counts.get(countKey(system, value)) === 1;
  }
  function propose(
    resource: any, extra: Partial<Pick<Candidate, "jiraId" | "removed" | "scope">> = {},
    emit = output.propose
  ) {
    validateResource(resource);
    const key = resource.resourceType + "/" + resource.id;
    emit({
      contract: COMMUNITY.version,
      key,
      body: serializeResource(resource),
      before: receipts.get(key),
      ...extra,
    });
  }
  const groups = [...byKey.values()].filter((g) => g.resourceType === "Group");
  const lookup = jiraSpaceLookup(groups.filter(g => !supplemental.has("Group/" + g.id)));
  const wikiById = new Map(source.spaces.map(s => ["cf-" + s.key.toLowerCase(), s]));
  function spaceMatches(g: any, key: string) {
    if (
      !g ||
      g.actual !== true ||
      g.type !== "practitioner" ||
      g.active === false ||
      g.modifierExtension ||
      g.meta.security ||
      !unique(g, SYS_SPACE_KEY, importedSpaceKey(key))
    )
      return false;
    const wiki = wikiById.get(g.id);
    if (key !== "JIRA" && (!wiki || importedSpaceKey(wiki.key) !== importedSpaceKey(key))) return false;
    const uri = key === "JIRA" ? JIRA : "https://confluence.hl7.org/display/" + wiki!.key;
    if (!same(extensions(g, EXT.projectSource), [{ url: EXT.projectSource, valueUrl: uri }])) return false;
    if (key === "JIRA") return g.id === "jira-other";
    return (
      g.id === "cf-" + key.toLowerCase() &&
      g.name === wiki!.name &&
      imported(g, uri, g.name, "Confluence space")
    );
  }
  const homes = new Map(plan.homes.map((h) => [h.home.valueReference.reference, h]));
  const eligible = new Set<string>();
  const restricted = new Set<string>();
  const orgs = new Map(plan.organizations.map((org) => ["Organization/" + org.id, org]));
  function stageUnit(key: string): boolean {
    if (eligible.has(key)) return true;
    if (!orgs.has(key)) return false;
    const org = orgs.get(key)!;
    orgs.delete(key);
    const entry = homes.get(key);
    const unit = review.units.find((u) => u.id === org.id)!;
    const group = entry && byKey.get(entry.subject);
    if (unit.newHome && (group || counts.has(countKey(SYS_SPACE_KEY, unit.home!))))
      throw Error("Restricted home conflicts with the input inventory");
    const fail = (reason: string) => {
      output.hold({ key, reason });
      return false;
    };
    if (byKey.has(key)) return fail("existing-organization");
    if (
      groups.some((g) => extensions(g, COMMUNITY.homeUnit).some((e) => e.valueReference?.reference === key))
    )
      return fail("existing-home");
    // Missing home metadata alone does not establish a public identity.
    if (!entry) return fail("public-identity-unverified");
    const expected = unit.home!;
    if (unit.newHome) {
      // The reviewed wiki source binds the exact space. This new Group
      // is never added to the lookup that reconstructs previous routing.
      const scope = newHomeScope(org.id);
      const home = {
        resourceType: "Group", id: entry.subject.slice(6), type: "practitioner", actual: true,
        name: source.spaces.find(s => s.key === expected)!.name,
        identifier: [{ system: SYS_SPACE_KEY, value: expected }],
        extension: [
          { url: EXT.projectSource, valueUrl: "https://confluence.hl7.org/display/" + expected },
          entry.home,
        ],
      };
      if (checkCommunitySpace(home).homeUnit !== key) return fail("home-contract");
      if (org.partOf && !stageUnit(org.partOf.reference)) return fail("unresolved-parent");
      if (unit.newHome.organization === "restricted") restricted.add(key);
      else eligible.add(key);
      propose(org, restricted.has(key) ? { scope } : {});
      propose(home, { scope });
      return eligible.has(key);
    }
    if (!group) return fail("missing-home");
    if (!spaceMatches(group, expected) || extensions(group, COMMUNITY.homeUnit).length)
      return fail("home-drift");
    const linked = { ...group, extension: [...group.extension, entry.home] };
    try {
      if (checkCommunitySpace(linked).homeUnit !== key) return fail("home-contract");
    } catch (error) {
      if (error instanceof InvalidPlacement) return fail("home-contract");
      throw error;
    }
    if (org.partOf && !stageUnit(org.partOf.reference)) return fail("unresolved-parent");
    propose(org);
    propose(linked);
    eligible.add(key);
    return true;
  }
  for (const org of plan.organizations) stageUnit("Organization/" + org.id);
  const rows = new Map<string, Mapping>();
  const ids = new Set<string>();
  for (const row of mappings) {
    if (
      rows.has(row.subject) ||
      (row.jiraId !== undefined &&
        (typeof row.jiraId !== "string" || !/^[1-9]\d*$/.test(row.jiraId) || ids.has(row.jiraId)))
    )
      throw Error("Ambiguous or invalid source issue identity");
    rows.set(row.subject, row);
    if (row.jiraId) ids.add(row.jiraId);
  }
  const history = new Map(review.historyOnly?.issues.map(item => [item.key, item]));
  const routes = new Map(review.issueRoutes?.map(item => [item.key, item]));
  function stageTask(key: string, t: any) {
    const fail = (reason: string) => output.hold({ key, reason });
    const row = rows.get(key);
    if (!row) {
      const hasJiraId = identifiers(t, SYS_SOURCE).some(
        value => typeof value === "string" && value.startsWith(JIRA + "/browse/")
      );
      return fail(hasJiraId ? "missing-mapping" : "unmapped-without-jira-identifier");
    }
    const project = row.key.split("-")[0];
    const expected = plan.issue(
      { key: row.key, project, work_group: row.values, updated_at: row.updated },
      row.jiraId
    );
    if (row.jiraId === undefined) return fail("source-identity-review");
    if (!same(expected, row)) return fail("mapping-drift");
    const decision = history.get(row.key);
    const route = routes.get(row.key);
    const approval = decision ?? route;
    if (approval) {
      const before = receipts.get(key)!;
      if ((row.status !== "review" && row.status !== "title") ||
          row.jiraId !== approval.jiraId || row.updated !== approval.updated ||
          !same(row.values, [approval.code]) || before.sha256 !== approval.headSHA256 ||
          before.version !== (decision?.finalStatus?.version ?? route?.version ?? 1))
        return fail(route ? "route-review" : "history-review");
    }
    if (decision) {
      // Only remove a retired code or a title from the current head. The
      // loader retains the full source Task at its original version. No effective
      // dates, current responsibility or identity follow from this choice.
      const states = t.businessStatus?.coding;
      const reasons = t.statusReason?.coding;
      const final = decision.finalStatus;
      const singleReason = reasons?.length === 1 && reasons[0]?.system === CS_RESOLUTION;
      const matchesDisposition = final
        ? states?.[0]?.code === final.state && (final.resolution === null
          ? t.statusReason === undefined && t.status === "cancelled"
          : singleReason && reasons[0].code === final.resolution &&
            FHIR_RESOLUTIONS.some(r => r.code === final.resolution && r.taskStatus === t.status))
        : singleReason && finalFeedbackDisposition(states?.[0]?.code, reasons[0].code, t.status);
      if (!t.executionPeriod?.end || states?.length !== 1 || states[0]?.system !== CS_STATE ||
          !matchesDisposition) return fail("history-review");
    } else if (route) {
      const states = t.businessStatus?.coding, reasons = t.statusReason?.coding;
      if (states?.length !== 1 || states[0]?.system !== CS_STATE || states[0].code !== route.state ||
          !FHIR_STATES.some(s => s.code === route.state && s.taskStatus === t.status) ||
          (route.resolution === null ? t.statusReason !== undefined :
            reasons?.length !== 1 || reasons[0]?.system !== CS_RESOLUTION || reasons[0].code !== route.resolution))
        return fail("route-review");
    } else if (row.status !== "assigned" && row.status !== "unassigned") return fail("source-" + row.status);
    const uri = JIRA + "/browse/" + row.key;
    if (!unique(t, SYS_ISSUE_KEY, row.key) || !unique(t, SYS_SOURCE, uri) || !row.updated)
      return fail("issue-drift");
    if (!imported(t, uri, row.key, MIRROR_VERSION, fhirTime(row.updated))) {
      fail("issue-drift");
      const earlier = output.earlier;
      const prior = earlier?.rows.get(key);
      // Validate the original revision against its own reviewed routing. Even
      // in transfer review, the same issue and tracker must still exist and
      // the new unit must be eligible independently of the earlier one.
      if (!earlier || !prior?.updated || receipts.get(key)?.version !== 1 ||
          prior.jiraId !== row.jiraId || prior.key !== row.key || prior.subject !== row.subject ||
          !same(prior.tracker, row.tracker) ||
          (prior.status !== "assigned" && prior.status !== "unassigned") ||
          !same(prior, plan.issue({ key: row.key, project, work_group: prior.values, updated_at: prior.updated }, row.jiraId)) ||
          (earlier.reviewTransfers ? routeProblem(row, project) : !same(prior, { ...row, updated: prior.updated })) ||
          !(Date.parse(fhirTime(prior.updated)!) < Date.parse(fhirTime(row.updated)!)) ||
          !imported(t, uri, row.key, MIRROR_VERSION, fhirTime(prior.updated))) return;
      // The current hold was already recorded. A failed historical
      // candidate adds no second hold and cannot enter the main output.
      return place(t, prior, project, () => {}, candidate => earlier.candidate(candidate, prior, row));
    }
    // Keep the actual Jira mapping for legacy space and field checks. A
    // private decision only supplies the destination of the new revision.
    place(t, row, project, fail, output.propose, route?.unit);
  }
  function routeProblem(row: Mapping, project: string) {
    const tracker = byKey.get(row.tracker.valueReference.reference);
    if (
      !tracker ||
      !unique(tracker, SYS_TRACKER_KEY, project) ||
      tracker.modifierExtension ||
      tracker.meta.security ||
      !same(
        tracker.code.coding?.filter((c: any) => c.system === CS_KIND).map((c: any) => c.code),
        ["tracker"]
      ) ||
      !same(extensions(tracker, EXT.trackerSource), [
        { url: EXT.trackerSource, valueUrl: JIRA + "/projects/" + project },
      ])
    )
      return "tracker-drift";
    const unit = row.responsibility?.valueReference.reference;
    if (unit && restricted.has(unit)) return "restricted-unit";
    if (unit && !eligible.has(unit)) return "unresolved-unit";
  }
  function place(
    t: any, row: Mapping, project: string, fail: (reason: string) => void, emit = output.propose,
    destination?: string
  ) {
    if (t.modifierExtension || t.meta.security || extensions(t, COMMUNITY.responsibleUnit).length)
      return fail("existing-policy-or-responsibility");
    const responsibility = destination ? {
      url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/" + destination },
    } : row.responsibility;
    const problem = routeProblem({ ...row, responsibility }, project);
    if (problem) return fail(problem);
    if (!same(extensions(t, EXT.issueTracker), [row.tracker])) return fail("tracker-drift");
    const unit = responsibility?.valueReference.reference;
    const code = row.values[0];
    const fields = extensions(t, EXT.issueField);
    if (fields.some((f) => extensions(f, "key").length !== 1 || !extensions(f, "key")[0].valueCode))
      return fail("invalid-field");
    const wg = fields.filter((f) => fieldKey(extensions(f, "key")[0].valueCode) === "workgroup");
    if (!same(wg, row.values.length ? [fieldExtension({ key: "workgroup", type: "choice" }, WORK_GROUPS[code])] : []))
      return fail("workgroup-drift");
    const old = lookup(code);
    const space = "Group/" + (old?.id ?? "jira-other");
    const group = byKey.get(space);
    const legacy = extensions(t, EXT.issueSpace);
    if (
      supplemental.has(space) ||
      !same(legacy, [{ url: EXT.issueSpace, valueReference: { reference: space } }]) ||
      !spaceMatches(group, old ? identifiers(old, SYS_SPACE_KEY)[0] : "JIRA") ||
      (old && unit && !destination && homes.get(unit)?.subject !== space)
    )
      return fail("space-drift");
    const removed = [...legacy, ...wg];
    const extension = t.extension.filter((e: any) => !removed.includes(e));
    if (responsibility) extension.push(responsibility);
    const candidate = { ...t, extension };
    try {
      if (checkCommunityIssue(candidate).responsibleUnit !== unit) return fail("issue-contract");
    } catch (error) {
      if (error instanceof InvalidPlacement) return fail("issue-contract");
      throw error;
    }
    propose(candidate, { jiraId: row.jiraId, removed }, emit);
  }
  const expected = receipts.values();
  for (const { key, scope, version, body } of allHeads()) {
    const original = expected.next().value;
    if (!original || original.key !== key || original.scope !== scope ||
        original.version !== version || original.sha256 !== hash(body))
      throw Error("Snapshot changed during conversion");
    if (key.startsWith("Task/")) stageTask(key, parseResource(body));
  }
  if (!expected.next().done) throw Error("Snapshot changed during conversion");
  // A sampled snapshot can legitimately omit most issues in the source.
  // Account for that direction separately, after validating both passes.
  if (output.outsideSnapshot)
    for (const [key, row] of rows) {
      if (receipts.has(key)) continue;
      // Missing by logical ID does not imply a new issue. An older import
      // could already own either business identifier under another ID.
      const taken = counts.has(countKey(SYS_ISSUE_KEY, row.key)) ||
        counts.has(countKey(SYS_SOURCE, JIRA + "/browse/" + row.key));
      output.outsideSnapshot(key, row, taken ? "existing-identifier" : routeProblem(row, row.key.split("-")[0]));
    }
  return receipts.values();
}
