import { authoritySystem as system } from "../src/ballot/authority";
import { demoCycles } from "../src/ballot/cycles-seed";
import { response } from "../src/ballot/model";
import { demoBase } from "./demo-target";

// These examples model organizational appointments. The public demo
// contains only artificial appointments, never HL7 membership credentials.
export function ballotRoleResources(now: number) {
  const at = new Date(now).toISOString();
  const owner = "sim-ballot-chair";
  const orgs = ["Example affiliate", "Example organization"].map((name, i) => ({
    resourceType: "Organization",
    id: "sim-ballot-org-" + i,
    active: true,
    name,
  }));
  const people = ["a", "b", "c", "d", "e", "contact"].map((k) => ({
    resourceType: "Practitioner",
    id: "sim-ballot-" + k,
    active: true,
    name: [{ text: "Ballot demo · " + (k === "contact" ? "Key contact" : "Member " + k.toUpperCase()) }],
  }));
  function role(id: string, code: string, key: string, index: number) {
    const org = orgs[index],
      person = people.find((p) => p.id === "sim-ballot-" + key);
    return {
      resourceType: "PractitionerRole",
      id: "sim-ballot-" + id,
      active: true,
      meta: { tag: [{ system, code: "demo" }] },
      code: [{ coding: [{ system, code }] }],
      period: { start: at },
      organization: org && { reference: "Organization/" + org.id, display: org.name },
      practitioner: key
        ? { reference: "Practitioner/sim-ballot-" + key, display: person?.name[0].text }
        : undefined,
      extension:
        code === "voter"
          ? [{ url: system + "/capacity", valueCode: index ? "organization" : "affiliate" }]
          : undefined,
    };
  }
  const roles = [
    role("coordinator", "coordinator", "chair", -1),
    role("key", "key-contact", "contact", 0),
    ...["a", "b", "d", "e"].map((k) => role("candidate-" + k, "candidate", k, 0)),
    role("candidate-c", "candidate", "c", 1),
    ...["a", "b", "c", ""].map((k, i) => role("seat-" + i, "voter", k, i === 2 ? 1 : 0)),
  ];
  const rows = people
    .slice(0, 3)
    .map((p, i) =>
      response(
        {
          id: "ballot-us-core-cycle-" + i,
          round: "ballot-us-core-cycle",
          member: p.id,
          authority: "sim-ballot-seat-" + i,
          authorityVersion: "1",
          capacity: i === 2 ? "organization" : "affiliate",
          organization: orgs[i === 2 ? 1 : 0].id,
          interest: "General Interest",
          explicit: "no-vote",
          votes: [],
        },
        owner,
        at,
      ),
    );
  // The original simulation already owns Member A, B and C and the coordinator.
  return [...orgs, ...people.slice(3), ...roles, ...demoCycles(owner, now), ...rows];
}

export async function seedBallotRoles() {
  const resources = ballotRoleResources(Date.now());
  const exists = await fetch(demoBase + "/PractitionerRole/sim-ballot-coordinator", { redirect: "error" });
  if (exists.ok) return;
  if (exists.status !== 404) throw Error("Can't verify ballot seed status");
  const entry = resources.map((resource) => ({
    resource,
    request: { method: "PUT", url: resource.resourceType + "/" + resource.id, ifNoneMatch: "*" },
  }));
  const res = await fetch(demoBase, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/fhir+json" },
    body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }),
  });
  if (!res.ok)
    throw Error(
      "Synthetic seat seed failed " +
        res.status +
        " " +
        (await res.json()).issue?.[0]?.diagnostics?.slice(0, 250),
    );
  console.log("Loaded synthetic ballot cycles and voting appointments.");
}
