import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { COMMUNITY, CS_KIND, EXT, SYS_ISSUE_KEY } from "../model";
import { authorityScope, policyResource } from "../engine/access/policy";
import { transaction } from "../engine/commit";
import { rebuildGeneration } from "../engine/generations";
import { withRuntimeRoles } from "../engine/roles/fixture";
import { seed } from "../engine/store";
import { subsettedTag } from "../engine/wire";
import {
  authorizeDecision,
  authorizeEdit,
  editPolicy,
  decisionPolicy,
  authorizeReassignment,
  reassignmentOptions,
  reassignmentPolicy,
  verifiedChair,
} from "./authority";

const dsn = process.env.ENGINE_TEST_DB;
const pc = "Organization/pc",
  oo = "Organization/oo",
  other = "Organization/other";
const pat = "Practitioner/pat",
  sam = "Practitioner/sam",
  lee = "Practitioner/lee";
const tracker = "Basic/tracker";
const now = new Date("2026-06-30T23:59:59.999Z");
const term = { start: "2026-01-01", end: "2026-06-30" };
const role = verifiedChair({ id: "pat-pc", practitioner: pat, unit: pc, ...term });
const rule = (mode: "assigned-unit" | "any-eligible-chair", triage = true, eligible = [pc, oo]) =>
  reassignmentPolicy({ id: "rule", tracker, mode, eligible, triage });
const decision = decisionPolicy({ id: "decision", tracker, eligible: [pc, oo] });
const crossGroup = decisionPolicy({ id: "decision", tracker, eligible: [pc, oo], mode: "any-eligible-chair" });
const decisionDenied = async (action: Promise<unknown>) =>
  expect(action).rejects.toMatchObject({ status: 403, message: "Decision unavailable" });
const assigned = rule("assigned-unit");
const anyChair = rule("any-eligible-chair");
const board = {
  resourceType: "Basic",
  id: "tracker",
  code: { coding: [{ system: CS_KIND, code: "tracker" }] },
};
const organization = (id: string) => ({ resourceType: "Organization", id, name: id, active: true });
const ref = (url: string, reference: string) => ({ url, valueReference: { reference } });
const issue = (unit?: string) => ({
  resourceType: "Task",
  id: "issue",
  status: "requested",
  intent: "order",
  description: "Review",
  priority: "routine",
  identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-1" }],
  code: { text: "Feedback" },
  businessStatus: { text: "Open" },
  owner: { reference: lee },
  extension: [ref(EXT.issueTracker, tracker), ...(unit ? [ref(COMMUNITY.responsibleUnit, unit)] : [])],
});
const denied = async (action: Promise<unknown>) =>
  expect(action).rejects.toMatchObject({ status: 403, message: "Reassignment unavailable" });

async function setup(owner: SQL, workflow: SQL) {
  await seed(owner, [
    ...[
      board,
      issue(pc),
      { resourceType: "Group", id: "a", type: "practitioner", actual: true },
      ...["pc", "oo", "other"].map(organization),
      ...["pat", "sam", "lee"].map((id) => ({ resourceType: "Practitioner", id, active: true })),
      // Identical vocabulary in ordinary public resources grants nothing.
      { ...anyChair, id: "directory-rule" },
      { ...role, id: "directory-role", practitioner: { reference: lee } },
    ].map((resource) => ({ resource, scope: "public" })),
    // A protected import can predate public visibility or provisioning of
    // some units. Neither endpoint should appear in the offered choices.
    { scope: "private", resource: organization("hidden") },
    ...[
      rule("assigned-unit", true, [pc, oo, "Organization/hidden", "Organization/missing"]),
      role,
      verifiedChair({ id: "sam-oo", practitioner: sam, unit: oo, role: "chair", ...term }),
      verifiedChair({ id: "lee-other", practitioner: lee, unit: other, ...term }),
      policyResource({
        id: "read",
        root: tracker,
        scope: "testing",
        managers: [lee],
        readers: [{ kind: "signed-in" }],
      }),
    ].map((resource) => ({ resource, scope: authorityScope })),
  ]);
  const [head] = await owner`select body from revision where key='Task/issue' and version=1`;
  const current = JSON.parse(head.body);
  async function put(resource: any, scope = authorityScope) {
    const result = await transaction(
      owner,
      { scope, actor: "fixture" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ resource, request: { method: "PUT", url: resource.resourceType + "/" + resource.id } }],
      }
    );
    return result.entry[0].resource;
  }
  const options = (actor = pat, task = current, at = now) =>
    workflow.begin("isolation level repeatable read read only", (tx) =>
      reassignmentOptions(tx, actor, task, at)
    );
  const authorize = (actor: string, dest: string | undefined, task = current, at = now) =>
    workflow.begin("isolation level serializable", (tx) =>
      authorizeReassignment(tx, actor, task, dest, at)
    );
  const decide = (actor = pat, task = current, write = true, transition = "resolve-change", at = now) =>
    workflow.begin(
      write ? "isolation level serializable" : "isolation level repeatable read read only",
      (tx) => authorizeDecision(tx, actor, task, transition, at, write)
    );
  const edit = (actor = pat, task = current, write = true, at = now) =>
    workflow.begin(
      write ? "isolation level serializable" : "isolation level repeatable read read only",
      tx => authorizeEdit(tx, actor, task, at, write)
    );
  return { owner, workflow, current, put, options, authorize, decide, edit };
}

function scenario(name: string, run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  test.skipIf(!dsn)(
    name,
    () => withRuntimeRoles(async (owner, _reader, workflow) => run(await setup(owner, workflow))),
    30000
  );
}

scenario(
  "Authority follows the current issue and policy across moves and generation changes",
  async ({ owner, current, put, options, authorize }) => {
    expect(await options()).toEqual({ units: [oo], triage: false });
    await authorize(pat, oo);
    await denied(authorize(pat, pc));
    await denied(authorize(pat, other));
    await denied(authorize(pat, "Organization/hidden"));
    await denied(authorize(pat, "Organization/missing"));
    await denied(authorize(sam, oo));
    await denied(authorize(lee, oo));
    await denied(options(pat, { ...current, description: "tampered" }));
    const moved = await put(issue(oo), "public");
    await denied(authorize(pat, oo, current));
    await denied(authorize(pat, pc, moved));
    await authorize(sam, pc, moved);
    await put(anyChair);
    await rebuildGeneration(owner);
    await authorize(pat, pc, moved);
    await authorize(sam, pc, moved);
    await denied(authorize(lee, pc, moved));
    await put(rule("any-eligible-chair", true, [pc, other]));
    await denied(authorize(pat, pc, moved)); // Source no longer eligible.
  }
);

scenario(
  "Triage requires explicit permission and a route out via any eligible chair",
  async ({ put, options, authorize }) => {
    await denied(authorize(pat, undefined));
    await put(rule("any-eligible-chair", false));
    await denied(authorize(sam, undefined));
    await put(anyChair);
    expect(await options(sam)).toEqual({ units: [oo], triage: true });
    await authorize(sam, undefined);
    const waiting = await put(issue(), "public");
    expect(await options(pat, waiting)).toEqual({ units: [pc, oo], triage: false });
    await authorize(sam, pc, waiting);
    await denied(authorize(lee, pc, waiting));
    await denied(authorize(sam, undefined, waiting));
    await put(rule("any-eligible-chair", false));
    await denied(authorize(sam, pc, waiting));
    await put(assigned);
    await denied(authorize(pat, pc, waiting));
  }
);

scenario(
  "UTC terms include both endpoints, expire without writes and reject ambiguous offices",
  async ({ put, options, authorize, current }) => {
    await authorize(pat, oo, current, new Date(term.start));
    await authorize(pat, oo, current, now);
    await denied(options(pat, current, new Date("2025-12-31T23:59:59.999Z")));
    await denied(authorize(pat, oo, current, new Date("2026-07-01T00:00:00Z")));
    await denied(options(pat, current, new Date(NaN)));
    for (const change of [
      { active: false },
      { period: { start: term.start } },
      { period: { ...term, end: "2026" } },
      { period: { start: term.end, end: term.start } },
      { period: { ...term, start: "2026-01-01T00:00:00Z" } },
      { extension: [{ ...role.extension[0], valueBoolean: false }] },
      { extension: undefined },
      { modifierExtension: role.extension },
      { implicitRules: "urn:unknown" },
      { _active: { extension: role.extension } },
      { practitioner: { reference: pat, type: "Patient" } },
      { code: [{ coding: [{ ...role.code[0].coding[0], code: "member" }] }] },
    ]) {
      await put({ ...role, ...change });
      await denied(options());
      await denied(authorize(pat, oo));
    }
    await put(role);
    await put({ ...role, id: "second", period: { start: "2025-01-01", end: "2025-12-31" } });
    await authorize(pat, oo);
    await put({ ...role, id: "second" });
    await denied(authorize(pat, oo));
  }
);

scenario(
  "Disabled, conflicting or malformed policy heads deny without revealing evidence",
  async ({ put, options, authorize }) => {
    const [enabled, mode, triage, ...units] = assigned.extension;
    for (const extension of [
      [{ ...enabled, valueBoolean: false }, mode, triage, ...units],
      [enabled, mode, ...units],
      [enabled, { ...mode, valueCode: "everyone" }, triage, ...units],
      [enabled, { ...mode, _valueCode: { extension: role.extension } }, triage, ...units],
      [...assigned.extension, triage],
      [...assigned.extension, units[0]],
      [...assigned.extension, ref(units[0].url, pat)],
    ]) {
      await put({ ...assigned, extension });
      await denied(options());
      await denied(authorize(pat, oo));
    }
    await put(assigned);
    await authorize(pat, oo);
    await put({ ...anyChair, id: "second" });
    await denied(options());
    await denied(authorize(sam, oo));
  }
);

scenario(
  "An invalid stored appointment never grants access through its reference posting",
  async ({ owner, authorize }) => {
    // Simulate malformed imported evidence behind otherwise correct postings.
    // Normal writes validate the body before it becomes the head.
    const key = "PractitionerRole/" + role.id;
    const [row] = await owner`select body from revision where key=${key} and version=1`;
    const current = JSON.parse(row.body);
    for (const change of [
      { meta: { ...current.meta, tag: [subsettedTag] } },
      { id: "other" },
      { meta: { ...current.meta, versionId: "2" } },
      { code: [null] },
    ]) {
      await owner`update revision set body=${JSON.stringify({
        ...current,
        ...change,
      })} where key=${key} and version=1`;
      await denied(authorize(pat, oo));
    }
  }
);

scenario(
  "Only active, public endpoints and an unambiguous tracker support a transfer",
  async ({ put, options, authorize }) => {
    await put({ ...organization("oo"), active: false }, "public");
    expect(await options()).toEqual({ units: [], triage: false });
    await denied(authorize(pat, oo));
    await put(organization("oo"), "public");
    await put({ ...organization("pc"), active: false }, "public");
    await denied(authorize(pat, oo));
    await put(organization("pc"), "public");
    await put(
      { ...board, code: { coding: [...board.code.coding, { system: CS_KIND, code: "other" }] } },
      "public"
    );
    await denied(options());
    await put(board, "public");
    await put({ resourceType: "Practitioner", id: "pat", active: false }, "public");
    await denied(authorize(pat, oo));
  }
);

scenario(
  "A concurrent evidence change or endpoint revocation forces serializable authorization to retry",
  async ({ workflow, put, current, authorize }) => {
    await denied(workflow.begin((tx) => reassignmentOptions(tx, pat, current, now)));
    await denied(
      workflow.begin("isolation level repeatable read", (tx) =>
        authorizeReassignment(tx, pat, current, oo, now)
      )
    );
    for (const [resource, scope] of [
      [{ ...role, active: false }, authorityScope],
      [{ ...organization("oo"), active: false }, "public"],
      [{ ...assigned, id: "competing-policy" }, authorityScope],
    ] as const) {
      await expect(
        workflow.begin("isolation level serializable", async (tx) => {
          expect(await reassignmentOptions(tx, pat, current, now)).toEqual({
            units: [oo],
            triage: false,
          });
          await put(resource, scope); // Commit from a different connection after this snapshot.
          await authorizeReassignment(tx, pat, current, oo, now);
        })
      ).rejects.toMatchObject({ errno: "40001" });
      await denied(authorize(pat, oo));
      await put(role);
      await put(organization("oo"), "public");
    }
  }
);

scenario(
  "Deleted authority heads cannot be replaced by directory lookalikes or retained history",
  async ({ owner, authorize, put }) => {
    const remove = (url: string) =>
      transaction(
        owner,
        { scope: authorityScope, actor: "fixture" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [{ request: { method: "DELETE", url } }],
        }
      );
    await authorize(pat, oo);
    await remove("PractitionerRole/" + role.id);
    await denied(authorize(pat, oo));
    await put(role);
    await authorize(pat, oo);
    await remove("Basic/" + assigned.id);
    await denied(authorize(pat, oo));
  }
);

scenario(
  "An authorized write holds the decision guard, Task and dependency heads until commit",
  async ({ owner, workflow, current }) => {
    await workflow.begin("isolation level serializable", async (tx) => {
      await authorizeReassignment(tx, pat, current, oo, now);
      await expect(owner`select * from decision_guard for update nowait`).rejects.toMatchObject({
        errno: "55P03",
      });
      for (const key of ["Task/issue", tracker, pat, pc, oo]) {
        await expect(
          owner`select key from resource where key=${key} for update nowait`
        ).rejects.toMatchObject({ errno: "55P03" });
      }
    });
    await owner`select * from decision_guard for update nowait`;
  }
);

scenario(
  "Resolve requires its own protected policy and follows the current responsible unit",
  async ({ put, decide, authorize, current }) => {
    await put(anyChair);
    await authorize(sam, oo);
    await put({ ...decision, id: "public-decision" }, "public");
    await decisionDenied(decide());
    await decisionDenied(decide(pat, current, false));
    await put(decision);
    await decide();
    await decide(pat, current, false);
    await decisionDenied(decide(sam)); // May reassign, chairs a different group.
    await decisionDenied(decide(lee)); // Assignee with a public lookalike role.
    await decisionDenied(decide(pat, current, false, "resolve-no-change"));
    await decisionDenied(decide(pat, current, true, "reassign"));
    await decisionDenied(decide(pat, current, true, "resolve-change", new Date("2026-07-01")));
    const moved = await put(issue(oo), "public");
    await decisionDenied(decide(pat, current));
    await decisionDenied(decide(pat, moved));
    await decide(sam, moved);
    await put(rule("assigned-unit", false, [pc]));
    await denied(authorize(sam, pc, moved));
    await decide(sam, moved); // Restricted reassignment policy has no bearing on decisions.
    const waiting = await put(issue(), "public");
    await decisionDenied(decide(sam, waiting));
    for (const extra of [
      ref(EXT.issueSpace, "Group/a"),
      ref(COMMUNITY.responsibleUnit, oo),
      { url: EXT.issueField, extension: [{ url: "key", valueCode: "workgroup" }] },
    ]) {
      const mixed = await put({ ...issue(pc), extension: [...issue(pc).extension, extra] }, "public");
      await decisionDenied(decide(pat, mixed));
    }
  }
);

scenario(
  "No-change and change-required resolutions have independent eligibility after a transfer",
  async ({ put, decide, current }) => {
    const action = "resolve-no-change";
    const policy = decisionPolicy({ id: "no-change", tracker, action, eligible: [pc] });
    await put(policy);
    await decide(pat, current, false, action);
    await decisionDenied(decide());
    await put(decision);
    await decide();
    await decide(pat, current, true, action);
    await decisionDenied(decide(sam, current, false, action));
    const moved = await put(issue(oo), "public");
    await decide(sam, moved);
    await decisionDenied(decide(sam, moved, true, action));
    await put(decisionPolicy({ id: "no-change", tracker, action, eligible: [oo] }));
    await decide(sam, moved, true, action);
    await decisionDenied(decide(pat, moved, true, action));
    await put({ ...policy, id: "second" });
    await decisionDenied(decide(sam, moved, true, action));
    await decide(sam, moved);
    await put({ ...policy, id: "ambiguous", code: { coding: [...policy.code.coding, ...decision.code.coding] } });
    await decisionDenied(decide(sam, moved));
  }
);

scenario(
  "Allow an assignee to answer only while assigned and explicitly enabled for provide-input",
  async ({ put, decide, current }) => {
    const action = "provide-input";
    const policy = decisionPolicy({ id: "answer", tracker, eligible: [pc], action });
    await put(policy);
    await decide(pat, current, true, action);
    await decisionDenied(decide(lee, current, false, action));
    const optIn = decisionPolicy({ id: "answer", tracker, eligible: [pc], action, allowAssignee: true });
    await put(optIn);
    await decide(lee, current, false, action);
    await decide(lee, current, true, action);
    await decisionDenied(decide(lee, current, true, "request-input"));
    const moved = await put({ ...issue(pc), owner: { reference: sam } }, "public");
    await decisionDenied(decide(lee, current, true, action));
    await decisionDenied(decide(lee, moved, true, action));
    await decide(sam, moved, true, action);
    await put({ ...optIn, extension: [...optIn.extension, optIn.extension[1]] });
    await decisionDenied(decide(sam, moved, true, action));
    await put({ ...optIn, code: decision.code });
    await decisionDenied(decide(pat, moved));
    await put(optIn);
    await put({ resourceType: "Practitioner", id: "sam", active: false }, "public");
    await decisionDenied(decide(sam, moved, true, action));
  }
);

scenario(
  "Decision mode belongs to one action and cannot widen routing, other actions or triage",
  async ({ put, current, decide, authorize }) => {
    await put(decisionPolicy({ id: "no-change", tracker, eligible: [pc, oo], action: "resolve-no-change" }));
    await put(crossGroup);
    for (const write of [false, true]) {
      await decide(sam, current, write);
      await decisionDenied(decide(lee, current, write));
      await decisionDenied(decide(sam, current, write, "resolve-no-change"));
      await decisionDenied(decide(sam, current, write, "resolve-change", new Date("2026-07-01")));
    }
    await denied(authorize(sam, oo));
    const moved = await put(issue(oo), "public");
    await decisionDenied(decide(pat, current));
    await decide(pat, moved);
    await decide(sam, moved);
    await put({ ...organization("pc"), active: false }, "public");
    await decisionDenied(decide(pat, moved));
    await decide(sam, moved);
    await put(organization("pc"), "public");
    await put({ ...organization("oo"), active: false }, "public");
    await decisionDenied(decide(pat, moved));
    await put(organization("oo"), "public");
    await put(decisionPolicy({ id: "decision", tracker, mode: "any-eligible-chair", eligible: [pc] }));
    await decisionDenied(decide(pat, moved));
    await put(crossGroup);
    await put(anyChair);
    const waiting = await put(issue(), "public");
    await authorize(sam, pc, waiting);
    await decisionDenied(decide(pat, waiting));
  }
);

scenario(
  "An out-of-group decision locks both units and rechecks concurrent changes to its policy",
  async ({ owner, workflow, current, put, decide }) => {
    await put(crossGroup);
    const action = "resolve-change";
    await workflow.begin("isolation level serializable", async tx => {
      await authorizeDecision(tx, sam, current, action, now, true);
      for (const key of [pc, oo])
        await expect(owner`select key from resource where key=${key} for update nowait`)
          .rejects.toMatchObject({ errno: "55P03" });
      expect((await owner`select key from resource where key=${other} for update nowait`).length).toBe(1);
    });
    await expect(workflow.begin("isolation level serializable", async tx => {
      await authorizeDecision(tx, sam, current, action, now, false);
      await put(decision);
      await authorizeDecision(tx, sam, current, action, now, true);
    })).rejects.toMatchObject({ errno: "40001" });
    await decisionDenied(decide(sam));
    await decide(pat);
  }
);

scenario(
  "Only one recognized, exact decision mode can grant an out-of-group action",
  async ({ put, current, decide }) => {
    const mode = crossGroup.extension[1]!;
    for (const extra of [
      [mode, mode],
      [{ ...mode, valueCode: "all-chairs" }],
      [{ url: mode.url, valueString: "any-eligible-chair" }],
      [anyChair.extension[1]],
    ]) {
      await put({ ...decision, extension: [...decision.extension, ...extra] });
      await decisionDenied(decide(sam, current, false));
      await decisionDenied(decide(pat));
    }
    await put(decisionPolicy({ id: "decision", tracker, eligible: [pc, oo], mode: "assigned-unit" }));
    await decide(pat);
    await decisionDenied(decide(sam));
  }
);

scenario(
  "Malformed, disabled, out-of-scope or competing decision policies deny access",
  async ({ put, decide, authorize, current }) => {
    const [enabled, first, second] = decision.extension;
    for (const extension of [
      [enabled, second],
      [enabled, first, first],
      [{ ...enabled, valueBoolean: false }, first],
      [enabled, first, ref(first.url, pat)],
      [enabled, first, ref("urn:unknown", pc)],
      [...decision.extension, enabled],
      [first, second],
    ]) {
      await put({ ...decision, extension });
      await decisionDenied(decide());
      await decisionDenied(decide(pat, current, false));
    }
    await put(decision);
    await decide();
    await put({ ...decision, id: "competitor" });
    await decisionDenied(decide());
    await authorize(pat, oo);
  }
);

scenario(
  "Current verified chair, active actor and responsible group are required for a decision",
  async ({ put, decide }) => {
    await put(decision);
    for (const change of [
      { active: false },
      { extension: [{ ...role.extension[0], valueBoolean: false }] },
      { period: { start: term.start } },
      { code: [{ text: "Co-chair" }] },
    ]) {
      await put({ ...role, ...change });
      await decisionDenied(decide());
    }
    await put(role);
    await put({ ...organization("pc"), active: false }, "public");
    await decisionDenied(decide());
    await put(organization("pc"), "public");
    await put({ resourceType: "Practitioner", id: "pat", active: false }, "public");
    await decisionDenied(decide());
    await put({ resourceType: "Practitioner", id: "pat", active: true }, "public");
    await decide();
    await put({ ...role, id: "second-office" });
    await decisionDenied(decide());
  }
);

scenario(
  "Decision writes require serializable isolation, lock dependencies and retry a stale snapshot",
  async ({ owner, workflow, current, put, decide }) => {
    await put(decision);
    const action = "resolve-change";
    await decisionDenied(
      workflow.begin("isolation level repeatable read", (tx) =>
        authorizeDecision(tx, pat, current, action, now, true)
      )
    );
    await workflow.begin("isolation level serializable", async (tx) => {
      await authorizeDecision(tx, pat, current, action, now, true);
      await expect(owner`select * from decision_guard for update nowait`).rejects.toMatchObject({
        errno: "55P03",
      });
      for (const key of ["Task/issue", tracker, pat, pc]) {
        await expect(
          owner`select key from resource where key=${key} for update nowait`
        ).rejects.toMatchObject({ errno: "55P03" });
      }
    });
    for (const [resource, scope] of [
      [{ ...role, active: false }, authorityScope],
      [issue(oo), "public"],
      [{ ...decision, id: "competing-policy" }, authorityScope],
    ] as const) {
      const task = await put(issue(pc), "public");
      await expect(
        workflow.begin("isolation level serializable", async (tx) => {
          await authorizeDecision(tx, pat, task, action, now, false);
          await put(resource, scope);
          await authorizeDecision(tx, pat, task, action, now, true);
        })
      ).rejects.toMatchObject({ errno: "40001" });
      await decisionDenied(decide(pat, task));
      await put(role);
    }
  }
);

scenario("first assignment during triage requires both current permissions", async ({ put, decide }) => {
  const waiting = await put(issue(), "public");
  const triage = (mode: "assigned-unit" | "any-eligible-chair", eligible = [pc, oo]) =>
    decisionPolicy({ id: "triage", tracker, action: "triage", eligible, mode });
  await put(triage("assigned-unit"));
  await decisionDenied(decide(pat, waiting, false, "triage"));
  await put(anyChair);
  for (const write of [false, true]) {
    expect(await decide(pat, waiting, write, "triage")).toEqual([{ reference: pc, display: "pc" }]);
    expect(await decide(sam, waiting, write, "triage")).toEqual([{ reference: oo, display: "oo" }]);
    await decisionDenied(decide(lee, waiting, write, "triage"));
    await decisionDenied(decide(pat, waiting, write, "triage", new Date("2026-07-01")));
  }
  await put(decision);
  await decisionDenied(decide(pat, waiting, false, "resolve-change"));
  await put(triage("any-eligible-chair", [pc, oo, other]));
  expect(await decide(pat, waiting, false, "triage")).toEqual([
    { reference: oo, display: "oo" }, { reference: pc, display: "pc" },
  ]);
  // A cross-group chair can only offer the intersection, even after a policy change.
  await put(triage("any-eligible-chair", [pc]));
  expect(await decide(pat, waiting, true, "triage")).toEqual([{ reference: pc, display: "pc" }]);
  await decisionDenied(decide(sam, waiting, true, "triage"));
  await put(rule("any-eligible-chair", false));
  await decisionDenied(decide(pat, waiting, true, "triage"));
});

const editDenied = (action: Promise<unknown>) =>
  expect(action).rejects.toMatchObject({ status: 403, message: "Edit unavailable" });
const editing = { id: "edit", tracker, eligible: [pc, oo] };
const named = editPolicy({ id: "edit", tracker, editors: [lee] });

scenario("Editing needs separate authority, with a tracker-wide named path and an assignment-aware chair path",
  async ({ put, current, edit, decide, authorize }) => {
    await put({ ...named, id: "public" }, "public");
    await put(crossGroup);
    await decide(sam);
    await authorize(pat, oo);
    for (const actor of [lee, pat, sam]) await editDenied(edit(actor));
    await put(editPolicy(editing));
    for (const write of [false, true]) {
      await edit(pat, current, write);
      await editDenied(edit(sam, current, write));
      await editDenied(edit(lee, current, write)); // Owner, public lookalike role, unrelated verified office.
      await editDenied(edit(pat, current, write, new Date("2026-07-01")));
    }
    const moved = await put(issue(oo), "public");
    await editDenied(edit(pat, current));
    await editDenied(edit(pat, moved));
    await edit(sam, moved);
    await put(editPolicy({ ...editing, mode: "any-eligible-chair", editors: [lee] }));
    await edit(pat, moved);
    await edit(lee, moved);
    await decisionDenied(decide(lee, moved));
    await denied(authorize(lee, pc, moved));
    await put({ ...organization("oo"), active: false }, "public");
    await editDenied(edit(pat, moved));
    await put(organization("oo"), "public");
    await put(editPolicy({ ...editing, mode: "any-eligible-chair", eligible: [pc] }));
    await editDenied(edit(pat, moved));
    const waiting = await put(issue(), "public");
    await edit(pat, waiting);
    await editDenied(edit(sam, waiting));
    await put(editPolicy(editing));
    await editDenied(edit(pat, waiting));
    await put(named);
    await edit(lee, waiting);
    await editDenied(edit(pat, waiting));
    await editDenied(edit(lee, moved));
    await put({ resourceType: "Practitioner", id: "lee", active: false }, "public");
    await editDenied(edit(lee, waiting));
  });

scenario("Malformed, disabled or competing editor rules fail closed without granting or blocking valid decisions",
  async ({ put, edit, decide, current }) => {
    await put(decision);
    for (const bad of [
      editPolicy({ id: "edit", tracker }), editPolicy({ ...editing, enabled: false }),
      editPolicy({ ...editing, editors: [lee, lee] }), editPolicy({ ...editing, editors: [pc] }),
      { ...named, extension: [...named.extension, decision.extension[0]] },
      { ...named, extension: [...named.extension, { ...named.extension[1], valueReference: { reference: lee, display: "Lee" } }] },
      { ...named, code: { text: "Missing code" } },
    ]) {
      await put(bad);
      await editDenied(edit(lee, current, false));
      await editDenied(edit(pat));
    }
    await put(named);
    await edit(lee);
    for (const competing of [
      named, { ...named, code: { text: "Unknown action" } },
      { ...named, subject: { reference: tracker + "/_history/1" } },
    ]) {
      await put({ ...competing, id: "other" });
      await editDenied(edit(lee));
      await decide();
    }
  });

scenario("Editing locks the reviewed Task, tracker, actor and authority and retries stale grants",
  async ({ workflow, owner, put, edit, current }) => {
    await put(named);
    await editDenied(workflow.begin("isolation level repeatable read", tx =>
      authorizeEdit(tx, lee, current, now, true)));
    await workflow.begin("isolation level serializable", async tx => {
      await authorizeEdit(tx, lee, current, now, true);
      await expect(owner`select * from decision_guard for update nowait`).rejects.toMatchObject({ errno: "55P03" });
      for (const key of [lee, tracker, "Task/issue"]) {
        await expect(owner`select key from resource where key=${key} for update nowait`)
          .rejects.toMatchObject({ errno: "55P03" });
      }
    });
    await expect(workflow.begin("isolation level serializable", async tx => {
      await authorizeEdit(tx, lee, current, now, false);
      await put(editPolicy(editing));
      await authorizeEdit(tx, lee, current, now, true);
    })).rejects.toMatchObject({ errno: "40001" });
    await editDenied(edit(lee));
    await edit(pat);
    await expect(workflow.begin("isolation level serializable", async tx => {
      await authorizeEdit(tx, pat, current, now, false);
      await put({ ...role, active: false });
      await authorizeEdit(tx, pat, current, now, true);
    })).rejects.toMatchObject({ errno: "40001" });
    await editDenied(edit(pat));
  });

scenario(
  "Named tracker grants remain personal, independent, revocable and bounded by active eligible groups",
  async ({ current, put, options, authorize, decide, edit }) => {
    const named = { tracker, eligible: [pc, oo], editors: [lee] };
    const route = reassignmentPolicy({ ...named, id: "rule", mode: "assigned-unit", triage: true });
    const triage = decisionPolicy({ ...named, id: "triage", action: "triage", eligible: [oo, other] });
    const resolve = decisionPolicy({ ...named, id: "resolve" });
    await put(route);
    expect(await options(lee)).toEqual({ units: [oo], triage: true });
    await authorize(lee, oo);
    await denied(authorize(lee, other));
    await decisionDenied(decide(lee));
    await expect(edit(lee)).rejects.toMatchObject({status: 403});
    await put(resolve);
    await decide(lee, current, false);
    await decide(lee);
    await put(decisionPolicy({ ...named, id: "resolve", enabled: false }));
    await decisionDenied(decide(lee));
    await put(resolve);
    await put({ ...organization("pc"), active: false }, "public");
    await decisionDenied(decide(lee));
    await denied(authorize(lee, oo));
    await put(organization("pc"), "public");

    const waiting = await put(issue(), "public");
    const first = (who = lee) => decide(who, waiting, true, "triage");
    await decisionDenied(first());
    await put(triage);
    const choices = [{ reference: oo, display: "oo" }];
    expect(await first()).toEqual(choices);
    await denied(authorize(pat, pc, waiting)); // assigned-unit chair has no personal grant
    await put(assigned);
    await decisionDenied(first());
    await put(reassignmentPolicy({ ...named, id: "rule", mode: "assigned-unit", triage: false }));
    await decisionDenied(first());
    await put(reassignmentPolicy({ ...named, id: "rule", mode: "assigned-unit", triage: true, enabled: false }));
    await decisionDenied(first());
    await put(route);
    await put({ ...organization("oo"), active: false }, "public");
    await decisionDenied(first());
    await put(organization("oo"), "public");
    await put({ resourceType: "Practitioner", id: "lee", active: false }, "public");
    await decisionDenied(first());
    await denied(authorize(lee, pc, waiting));

    // One power can also come from an appointment and one from a named grant.
    await put(reassignmentPolicy({ ...named, editors: [sam], id: "rule", mode: "assigned-unit", triage: true }));
    expect(await first(sam)).toEqual(choices);
    await put(anyChair);
    await put(decisionPolicy({ ...named, id: "triage", action: "triage", editors: [pat], eligible: [oo] }));
    expect(await first(pat)).toEqual(choices);
  }
);
