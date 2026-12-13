// Demo delegation is separate from the historical attendance roster.
import { demoBase } from "./demo-target";
import { adminGroup, grantSystem } from "../src/workflow/access";

const url = demoBase + "/Group/" + adminGroup;
const current = await fetch(url, { redirect: "error" });
if (current.status === 404) {
  const resource = {
    resourceType: "Group",
    id: adminGroup,
    active: true,
    actual: true,
    type: "practitioner",
    identifier: [{ system: grantSystem, value: "administrator" }],
    name: "Demo issue administrators",
    member: [{ entity: { reference: "Practitioner/u-you" } }],
  };
  const saved = await fetch(url, {
    method: "PUT",
    redirect: "error",
    headers: { "Content-Type": "application/fhir+json", "If-None-Match": "*" },
    body: JSON.stringify(resource),
  });
  if (!saved.ok) throw Error("Demo administrator group HTTP " + saved.status);
  console.log("Installed the Demo User as an issue administrator");
} else if (!current.ok) throw Error("Demo administrator lookup HTTP " + current.status);
