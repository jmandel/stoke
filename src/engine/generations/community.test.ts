// Exercises the proposed resource shapes through the native reader, without
// installing a new profile, operation or authorization rule.
import { SQL } from "bun";
import { expect, test } from "bun:test";
import { importSourceExt } from "../../connectathon/model";
import {
  CS_KIND,
  EXT,
  COMMUNITY,
  SYS_ISSUE_KEY,
  SYS_SOURCE,
  SYS_SPACE_KEY,
  SYS_TRACKER_KEY,
  fieldExtension,
} from "../../model";
import { inventory, prepareUnits } from "../../port/communityOrganizations";
import { shadowResources } from "../../port/communityResources";
import { authorityScope, policyResource } from "../access";
import { transaction } from "../commit";
import { ScopedService } from "../service";
import { initialize, seed } from "../store";
import {
  checkCommunityIssue,
  checkCommunitySpace,
  checkCommunityLink,
  InvalidPlacement,
} from "../validation/community";
import { checkIssue } from "../validation/issue";
import { parseResource } from "../wire";
import { rebuildGeneration } from "./index";

const ref = (url: string, reference: string) => ({ url, valueReference: { reference } });

const viewer = "Practitioner/reader";
const other = "Practitioner/assignee";
const team = "Basic/tracker-closed";
const project = "Group/private-project";

function fixture() {
  const spaces = [
    { key: "PC", name: "Patient Care" },
    { key: "OO", name: "Orders & Observations" },
  ];
  const source = inventory([], spaces);
  const review = {
    version: source.version,
    reviewer: "Synthetic",
    reason: "Fixture only",
    units: spaces.map(({ key, name }) => ({
      id: key.toLowerCase(),
      name,
      kind: "workgroup",
      home: key,
      routes: [{ tracker: "FHIR", code: key.toLowerCase() }],
    })),
  };
  const imported = "2026-01-01";
  const groups = spaces.map(({ key, name }) => {
    const url = "https://confluence.hl7.org/display/" + key;
    return {
      resourceType: "Group",
      actual: true,
      type: "practitioner",
      id: "cf-" + key.toLowerCase(),
      name,
      identifier: [{ system: SYS_SPACE_KEY, value: key }],
      extension: [
        { url: EXT.projectSource, valueUrl: url },
        importSourceExt({ url, title: name, imported, note: "Confluence space" }),
      ],
    };
  });
  const tracker = {
    resourceType: "Basic",
    id: "tracker-fhir",
    code: { coding: [{ system: CS_KIND, code: "tracker" }] },
    identifier: [{ system: SYS_TRACKER_KEY, value: "FHIR" }],
    extension: [{ url: EXT.trackerSource, valueUrl: "https://jira.hl7.org/projects/FHIR" }],
  };
  const key = "FHIR-1",
    url = "https://jira.hl7.org/browse/" + key,
    updated = "2025-12-30T01:02:03.000Z";
  const legacy = {
    resourceType: "Task",
    id: "jira-fhir-1",
    status: "requested",
    intent: "order",
    description: "Review a synthetic definition",
    priority: "routine",
    code: { text: "Feedback" },
    businessStatus: { text: "Open" },
    identifier: [
      { system: SYS_ISSUE_KEY, value: key },
      { system: SYS_SOURCE, value: url },
    ],
    owner: { reference: other },
    extension: [
      ref(EXT.issueTracker, "Basic/tracker-fhir"),
      ref(EXT.issueSpace, "Group/cf-pc"),
      fieldExtension({ key: "workgroup", type: "choice" }, "Patient Care"),
      importSourceExt({ url, title: key, imported, lastEdited: updated, note: "mirror-jira v4" }),
    ],
  };
  checkIssue(legacy);
  const heads = [...groups, tracker, legacy].map((r) => ({
    key: r.resourceType + "/" + r.id,
    scope: "public",
    version: 1,
    body: JSON.stringify({ ...r, meta: { versionId: "1" } }),
  }));
  const plan = prepareUnits(source, review);
  const route = (code: string) =>
    plan.issue({ project: "FHIR", key, updated_at: updated, work_group: [code] }, "123");
  const { conflicts, proposals } = shadowResources(source, review, heads, [route("pc")]);
  expect(conflicts).toEqual([]);
  const records = proposals.map((p) => JSON.parse(p.body));
  const task = records.find((r) => r.resourceType === "Task");
  expect(() => checkIssue(task)).toThrow("Task.extension:space");
  // A separate synthetic tracker exercises hidden history. No protected
  // resource is supplied to the public-only rehearsal.
  const restricted = {
    ...task,
    id: "closed-1",
    identifier: [{ system: SYS_ISSUE_KEY, value: "CLOSED-1" }],
    extension: [ref(EXT.issueTracker, team), route("pc").responsibility],
  };
  const reassign = (t: any) => ({
    ...t,
    extension: [
      ...t.extension.filter((e: any) => e.url !== COMMUNITY.responsibleUnit),
      route("oo").responsibility,
    ],
  });
  return { records: [...records, tracker], task, restricted, reassign };
}

const dsn = process.env.ENGINE_TEST_DB;
test.skipIf(!dsn)(
  "Community proposals survive R4 reads, reassignment, rebuild and independent scope revocation",
  async () => {
    const target = new URL(dsn!);
    const name = "community_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(dsn!);
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    target.pathname = "/" + name;
    const db = new SQL(target.href);
    try {
      await initialize(db);
      const { records, task, restricted, reassign } = fixture();
      const root = "http://localhost/fhir";
      const service = new ScopedService(db, root, crypto.randomUUID());
      const request = async (actor: string, path: string, status = 200) => {
        const response = await service.handle(new Request(root + "/" + path), actor);
        expect(response.status).toBe(status);
        return (await response.json()) as any;
      };
      const readers = (scope: string, active = true) => ({
        resourceType: "Group",
        id: "readers-" + scope,
        actual: true,
        type: "practitioner",
        active,
        member: [{ entity: { reference: viewer } }],
      });
      const policy = (scope: string, root: string) =>
        policyResource({
          id: "policy-" + scope,
          scope,
          root,
          managers: ["Practitioner/admin"],
          readers: [{ kind: "group", reference: "Group/" + readers(scope).id }],
        });
      const trackerScope = "restricted",
        projectScope = "project";
      const tracker = {
        resourceType: "Basic",
        id: "tracker-closed",
        code: { coding: [{ system: CS_KIND, code: "tracker" }] },
        identifier: [{ system: SYS_TRACKER_KEY, value: "CLOSED" }],
      };
      // The public endpoint is visible to everyone. Both the project and
      // relationship occupy the more restrictive project scope.
      const link = {
        resourceType: "Basic",
        id: "private-link",
        code: { coding: [{ system: CS_KIND, code: "related-space" }] },
        subject: { reference: "Task/jira-fhir-1" },
        extension: [ref(COMMUNITY.relatedSpace, project)],
      };
      await seed(db, [
        ...[trackerScope, projectScope].map((scope) => ({ resource: readers(scope), scope: authorityScope })),
        ...["assignee", "reader", "admin"].map((id) => ({
          scope: "public",
          resource: { resourceType: "Practitioner", id, active: true },
        })),
        {
          resource: { resourceType: "Group", id: "private-project", type: "practitioner", actual: true },
          scope: projectScope,
        },
        { resource: policy(trackerScope, team), scope: authorityScope },
        { resource: policy(projectScope, project), scope: authorityScope },
      ]);
      // Only this fixture opts into validating the exact serialized candidate.
      // The generic preview below demonstrates behavior without the hook.
      const requiredCheck = {
        timeoutMs: 1000,
        async validate(body: string) {
          const resource = parseResource(body);
          try {
            if (resource.resourceType === "Task") checkCommunityIssue(resource);
            if (resource.resourceType === "Group") checkCommunitySpace(resource);
            if (
              resource.resourceType === "Basic" &&
              resource.code.coding?.some((c: any) => c.system === CS_KIND && c.code === "related-space")
            )
              checkCommunityLink(resource);
          } catch (error) {
            if (!(error instanceof InvalidPlacement)) throw error;
            return { resourceType: "OperationOutcome", issue: [{ severity: "error", code: "invalid" }] };
          }
          return {
            resourceType: "OperationOutcome",
            issue: [{ severity: "information", code: "informational" }],
          };
        },
      };
      const write = (
        scope: string,
        resources: any[],
        condition: { ifMatch: string } | { ifNoneMatch: string },
        genericPreview = false
      ) =>
        transaction(
          db,
          {
            scope,
            actor: "fixture",
            preview: genericPreview,
            requiredCheck: genericPreview || scope === authorityScope ? undefined : requiredCheck,
          },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: resources.map((resource) => ({
              resource,
              request: { method: "PUT", url: resource.resourceType + "/" + resource.id, ...condition },
            })),
          }
        );
      const create = (scope: string, resources: any[]) => write(scope, resources, { ifNoneMatch: "*" });
      const update = (scope: string, resource: any) => write(scope, [resource], { ifMatch: 'W/"1"' });
      await create("public", records);
      await create(trackerScope, [tracker, restricted]);
      await expect(create("public", [link])).rejects.toMatchObject({ status: 422 });
      await expect(
        create(projectScope, [{ ...link, subject: { reference: "Task/closed-1" } }])
      ).rejects.toMatchObject({ status: 422 });
      await create(projectScope, [link]);
      const count = async (actor: string, path: string, expected: number) => {
        const page = await request(actor, path + "&_summary=count");
        expect(page.total).toBe(expected);
        expect(page.entry ?? []).toHaveLength(0);
      };
      const assigned = "Task?responsible-unit=Organization/";
      const related = "Basic?related-space=" + project;
      const verifyAssignments = async (actor: string, authorized: boolean) => {
        await count(actor, assigned + "pc", 0);
        await count(actor, "Task?responsible-unit:Organization.name=Orders", authorized ? 2 : 1);
        await count(actor, "Organization?_has:Task:responsible-unit:tracker=" + team, authorized ? 1 : 0);
        const page = await request(actor, assigned + "oo&_sort=_id&_include=Task:responsible-unit");
        expect(page.total).toBe(authorized ? 2 : 1);
        expect(page.entry.map((e: any) => e.resource.id)).toEqual(
          authorized ? ["closed-1", "jira-fhir-1", "oo"] : ["jira-fhir-1", "oo"]
        );
      };
      const verifyRelated = async (actor: string, authorized: boolean) => {
        await count(actor, "Task?_has:Basic:subject:related-space=" + project, authorized ? 1 : 0);
        await count(actor, "Basic?related-space:Group._id=private-project", authorized ? 1 : 0);
        const page = await request(actor, related + "&_include=Basic:related-space&_include=Basic:subject");
        expect(page.total).toBe(authorized ? 1 : 0);
        expect((page.entry ?? []).map((e: any) => e.resource.id).sort()).toEqual(
          authorized ? ["jira-fhir-1", "private-link", "private-project"] : []
        );
      };
      await count(viewer, assigned + "pc", 2);
      await count(other, assigned + "pc", 1);
      await count(viewer, assigned + "oo", 0);
      const put = await service.handle(
        new Request(root + "/Task/jira-fhir-1", {
          method: "PUT",
          headers: { "content-type": "application/fhir+json" },
          body: JSON.stringify(reassign(task)),
        }),
        viewer
      );
      expect(put.status).toBe(405);
      const missing = {
        ...task,
        extension: task.extension.map((e: any) =>
          e.url === COMMUNITY.responsibleUnit ? ref(COMMUNITY.responsibleUnit, "Organization/missing") : e
        ),
      };
      await expect(update("public", missing)).rejects.toMatchObject({ status: 422 });
      // Characterize a release blocker without persisting a malformed assignment.
      // Generic R4 validation checks references but cannot enforce one responsible unit.
      const ambiguous = {
        ...task,
        extension: [...task.extension, ref(COMMUNITY.responsibleUnit, "Organization/oo")],
      };
      expect(() => checkCommunityIssue(ambiguous)).toThrow("Task.extension:responsibleUnit");
      const preview = await write("public", [ambiguous], { ifMatch: 'W/"1"' }, true);
      expect(preview.issue[0].severity).toBe("information");
      await expect(update("public", ambiguous)).rejects.toMatchObject({ status: 422 });
      for (const [scope, resource] of [
        ["public", task],
        [trackerScope, restricted],
      ] as const) {
        await update(scope, reassign(resource));
        await expect(update(scope, resource)).rejects.toMatchObject({ status: 412 });
      }
      await expect(update("public", restricted)).rejects.toMatchObject({ status: 404 });
      const history = async (actor: string, path: string) => {
        const page = await request(actor, path + "/_history");
        expect(page.total).toBe(2);
        expect(JSON.stringify(page)).not.toContain("private-");
        for (const [index, unit] of ["oo", "pc"].entries()) {
          const version = String(2 - index);
          const resource = page.entry[index].resource;
          expect(resource).toEqual(await request(actor, path + "/_history/" + version));
          expect(checkCommunityIssue(resource)).toEqual({
            assignee: other,
            responsibleUnit: "Organization/" + unit,
            tracker: path === "Task/closed-1" ? team : "Basic/tracker-fhir",
          });
          if (index === 0) expect(await request(actor, path)).toEqual(resource);
        }
      };
      const hidden = async (actor: string, path: string) => {
        const [kind, id] = path.split("/");
        const page = await request(actor, kind + "?_id=" + id);
        expect(page.total).toBe(0);
        expect(page.entry ?? []).toHaveLength(0);
        for (const suffix of ["", "/_history", "/_history/1"]) await request(actor, path + suffix, 404);
      };
      const verify = async () => {
        for (const unit of ["oo", "pc"]) {
          const group = await request(other, "Group/cf-" + unit);
          expect(checkCommunitySpace(group).homeUnit).toBe("Organization/" + unit);
          expect((await request(other, "Organization/" + unit)).id).toBe(unit);
        }
        await history(other, "Task/jira-fhir-1");
        await history(viewer, "Task/closed-1");
        await hidden(other, "Task/closed-1");
        await hidden(other, "Basic/private-link");
        await hidden(other, project);
        expect(checkCommunityLink(await request(viewer, "Basic/private-link"))).toEqual({
          issue: "Task/jira-fhir-1",
          relatedSpace: project,
        });
        const query = "Task?owner=" + other + "&tracker=" + team + "&_include=Task:owner";
        const visible = await request(viewer, query);
        expect(visible.total).toBe(1);
        expect(visible.entry.map((e: any) => e.resource.id)).toEqual(["closed-1", "assignee"]);
        expect((await request(other, query)).total).toBe(0);
        expect((await request(other, "Task?space=Group/cf-pc")).total).toBe(0);
        const home = await request(other, "Group?home-unit=Organization/oo&_include=Group:home-unit");
        expect(home.total).toBe(1);
        expect(home.entry.map((e: any) => e.resource.id)).toEqual(["cf-oo", "oo"]);
        await count(other, "Group?home-unit:Organization.name=Orders", 1);
        for (const actor of [viewer, other]) {
          await verifyAssignments(actor, actor === viewer);
          await verifyRelated(actor, actor === viewer);
        }
      };
      await verify();
      await rebuildGeneration(db);
      await verify();
      // Generic transactions cannot replace a policy pointing across scopes.
      // The seeded fixture uses independent authority Groups for revocation.
      await expect(update(authorityScope, policy(trackerScope, team))).rejects.toMatchObject({ status: 422 });
      await update(authorityScope, readers(trackerScope, false));
      await hidden(viewer, "Task/closed-1");
      await verifyAssignments(viewer, false);
      await verifyRelated(viewer, true);
      expect(await request(viewer, "Basic/private-link")).toMatchObject(link);
      await update(authorityScope, readers(projectScope, false));
      await hidden(viewer, "Basic/private-link");
      await hidden(viewer, project);
      await verifyRelated(viewer, false);
      await history(viewer, "Task/jira-fhir-1");
    } finally {
      await db.close();
    }
  },
  30000
);
