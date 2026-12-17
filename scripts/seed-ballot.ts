import {seedBallotRoles} from "./seed-ballot-roles";
// Deliberately synthetic member accounts. No real member is registered by this seed.
import { demoBase } from "./demo-target";
import { ballotForm, response } from "../src/ballot/model";
const id = "ballot-us-core-demo";
const existing = await fetch(demoBase + "/Questionnaire/" + id, { redirect: "error" });
if (existing.ok) {
  console.log("Retained simulation");
  await seedBallotRoles();
  process.exit(0);
}
if (existing.status !== 404) throw Error("Unexpected local ballot lookup " + existing.status);
const now = Date.now(),
  at = new Date(now).toISOString();
const users = ["chair", "a", "b", "c"].map((key) => ({
  resourceType: "Practitioner",
  id: "sim-ballot-" + key,
  active: true,
  name: [{ text: "Ballot demo · " + (key === "chair" ? "Coordinator" : "Member " + key.toUpperCase()) }],
}));
const owner = users[0].id;
const form = ballotForm({
  id,
  owner,
  title: "US Core · simulated ballot",
  phase: "registration",
  specification: "FHIR-us-core",
  artifacts: [],
  pages: [],
  opens: at,
  ends: new Date(now + 7 * 86400000).toISOString(),
});
const registrations = users
  .slice(1)
  .map((u, index) =>
    response(
      {
        id: id + "-" + index,
        round: id,
        member: u.id,
        organization: index < 2 ? "Example affiliate" : "Example organization",
        explicit: "no-vote",
        votes: [],
      },
      owner,
      at,
    ),
  );
const entry = [...users, form, ...registrations].map((resource) => ({
  resource,
  request: { method: "PUT", url: resource.resourceType + "/" + resource.id, ifNoneMatch: "*" },
}));
const r = await fetch(demoBase, {
  method: "POST",
  redirect: "error",
  headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
  body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }),
});
if (!r.ok) throw Error("Ballot seed failed " + r.status);
console.log("Simulated roster", registrations.length);
await seedBallotRoles();
