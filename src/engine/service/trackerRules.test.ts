import { test, expect } from "bun:test";
import { decisionPolicy, editPolicy, reassignmentPolicy, verifiedChair } from "../../community/authority";
import { intakePolicy } from "../../community/intake";
import { decodeTrackerRules } from "../../community/trackerRules";
import { transaction } from "../commit";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { ScopedService } from "./index";

test.skipIf(!process.env.ENGINE_TEST_DB)("workspace operator sees the current tracker policies and first-assignment intersection", async () => {
  await withRuntimeRoles(async (owner, _reader, workflow) => {
    const { seed: resources } = await decisionFixtures();
    const base = "http://localhost/fhir", tracker = "Basic/tracker-fhir";
    const sam = "Practitioner/sam", drew = "Practitioner/drew";
    const [a,b,c] = ["Organization/a","Organization/b","Organization/c"];
    const appointment = (id: string, practitioner: string, unit: string, end = "2099-12-31") =>
      verifiedChair({ id, practitioner, unit, start: "2000-01-01", end });
    const privateTracker = {
      ...resources.find(r => r.resourceType === "Basic" && r.id === "tracker-fhir"),
      id: "hidden-tracker", identifier: undefined,
    };
    const grant = [
      { resourceType: "Group", id: "stoke-space-admins", type: "practitioner", actual: true, active: true,
        member: [{ entity: { reference: sam } }] },
      intakePolicy("Basic/hidden-tracker", [sam], "private-rule"),
      intakePolicy(tracker, "signed-in"), editPolicy({ id: "edit", tracker, editors: [drew] }),
      reassignmentPolicy({ id: "route", tracker, mode: "any-eligible-chair", eligible: [a,b], triage: true }),
      decisionPolicy({ id: "triage", tracker, mode: "any-eligible-chair", action: "triage", eligible: [b,c] }),
      decisionPolicy({ id: "answer", tracker, action: "provide-input", allowAssignee: true, eligible: [a] }),
      decisionPolicy({ id: "defer", tracker, action: "defer", enabled: false, eligible: [c] }),
      appointment("left", drew, a), appointment("right", drew, c), appointment("single", sam, c),
      appointment("expired", sam, b, "2001-09-30"),
    ];
    for (const r of resources) if (r.resourceType === "Practitioner") r.active = true;
    await seed(owner, [
      { scope: "restricted", resource: privateTracker },
      ...resources.map(resource => ({ scope: "public", resource })),
      ...["a","b","c"].map(id => ({ scope: "public",
        resource: { resourceType: "Organization", id, active: true, name: "Group " + id } })),
      ...grant.map(resource => ({ scope: "authority", resource })),
    ]);
    const service = new ScopedService(workflow, base, "test");
    const path = base + "/Basic/$tracker-rules";
    const read = (who?: string, init?: RequestInit) => service.handle(new Request(path, init), who, "github");
    const metadata = await (await service.handle(new Request(base + "/metadata"))).json();
    validateResource(metadata);
    const contract = metadata.contained.find((op: any) => op.code === "tracker-rules");
    validateResource(contract);
    expect(contract).toMatchObject({ type: true, instance: false, resource: ["Basic"], affectsState: false });
    expect((await read()).status).toBe(403);
    expect((await read(drew)).status).toBe(403);
    expect((await read(sam, { method: "POST" })).status).toBe(405);
    expect((await read(sam, { headers: { authorization: "Bearer issue" } })).status).toBe(403);
    expect((await service.handle(new Request(path), sam, "picked")).status).toBe(403);
    const response = await read(sam);
    const body = await response.json();
    expect(body.resourceType).toBe("Parameters");
    expect(response.headers.get("cache-control")).toContain("no-store");
    validateResource(body);
    const data = decodeTrackerRules(body);
    const board = data.trackers.find(t => t.reference === tracker)!;
    const rule = (action: string) => board.rules.find(r => r.action === action);
    expect(rule("create-issue")).toMatchObject({ state: "enabled", signedIn: true, supported: true });
    expect(rule("defer")).toMatchObject({ state: "disabled" });
    expect(rule("provide-input")).toMatchObject({ mode: "assigned-unit", allowAssignee: true });
    expect(rule("edit-issue")?.people[0].reference).toBe(drew);
    expect(rule("withdraw")).toMatchObject({ state: "missing" });
    expect(rule("triage")).toMatchObject({ mode: "any-eligible-chair", version: "1", reference: "Basic/triage" });
    expect(board.firstAssignment.map(g => g.reference)).toEqual([b]);
    expect(board.firstChairs.map(g => g.reference)).toEqual([drew]);
    expect(data.appointments.length).toBe(3);
    expect(JSON.stringify(body)).not.toContain("expired");
    expect(JSON.stringify(body)).not.toContain("hidden-tracker");
    expect(JSON.stringify(body)).not.toContain("private-rule");
    expect(new Set(board.rules.filter(r => r.action.startsWith("propose")).map(r => r.label)).size).toBe(3);

    // Current head changes must be visible on the very next read.
    const update = (entry: any[]) => transaction(owner, { scope: "authority", actor: "fixture" },
      { resourceType: "Bundle", type: "transaction", entry });
    const changed = decisionPolicy({ id: "triage", tracker, action: "triage", eligible: [b,c] });
    await update([{ resource: changed, request: { method: "PUT", url: "Basic/triage", ifMatch: 'W/"1"' } }]);
    const refresh = async () => decodeTrackerRules(await (await read(sam)).json()).trackers.find(t => t.reference === tracker)!;
    const revised = await refresh();
    expect(revised.rules.find(r => r.action === "triage")).toMatchObject({ mode: "assigned-unit", version: "2" });
    expect(revised.firstChairs).toEqual([]); // Drew cannot accept for b.
    expect(revised.firstNamed).toEqual([]);
    const personal = { tracker, eligible: [a, b], editors: [sam] };
    const route = reassignmentPolicy({ ...personal, id: "route", mode: "assigned-unit", triage: true });
    await update([{resource: route, request: {method: "PUT", url: "Basic/route", ifMatch: 'W/"1"'}}]);
    expect((await refresh()).firstNamed).toEqual([]); // Only routing.
    const triage = decisionPolicy({ ...personal, id: "triage", action: "triage" });
    await update([{resource: triage, request: {method: "PUT", url: "Basic/triage", ifMatch: 'W/"2"'}}]);
    const granted = await refresh();
    expect(granted.firstNamed.map(p => p.reference)).toEqual([sam]);
    expect(granted.firstChairs).toEqual([]);
    for (const action of ["triage","reassign"]) {
      expect(granted.rules.find(r => r.action === action)).toMatchObject({
        directOnly: true, people: [{reference: sam, active: true}],
      });
    }
    expect(granted.rules.find(r => r.action === "edit-issue")?.directOnly).toBeFalse();
    await update([{ resource: intakePolicy(tracker, [drew], "another"),
      request: { method: "PUT", url: "Basic/another", ifNoneMatch: "*" } }]);
    expect((await refresh()).rules.find(r => r.action === "create-issue")?.state).toBe("invalid");
    await update([{ request: { method: "DELETE", url: "Group/stoke-space-admins", ifMatch: 'W/"1"' } }]);
    expect((await read(sam)).status).toBe(403);
  });
});
