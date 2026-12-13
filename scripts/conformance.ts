// Publishes the conformance resources the data refers to: CodeSystems and ValueSets
// for every coded value, a StructureDefinition for every extension, an "issue"
// profile on Task, and the custom SearchParameters (run it before loading data). Each canonical URL resolves on this server, e.g.
// https://stoke.exe.xyz/fhir/StructureDefinition/sprint is StructureDefinition/sprint.
// Safe to re-run: everything is a PUT with a fixed id.
// usage: bun scripts/conformance.ts http://localhost:8080/fhir
import { CS_KIND, EXT, basicToWorkflow, type Workflow } from "../src/model";
import { definitions } from "../src/conformance/definitions";

const wikiOnly = process.argv.includes("--wiki-only");
const workflowsOnly = process.argv.includes("--workflows-only");
const FHIR = process.argv[2] ?? "http://localhost:8080/fhir";
async function fhir(method: string, path: string, body?: any) {
  const r = await fetch(`${FHIR}/${path}`, {
    method,
    headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 2000)}`);
  return text ? JSON.parse(text) : null;
}

const workflowsOnServer: Workflow[] = [];
for (let url: string | undefined = `Basic?code=${encodeURIComponent(`${CS_KIND}|workflow`)}&_count=200`; url;) {
  const b: any = await fhir("GET", url.replace(/^.*?\/fhir\/?/, ""));
  for (const e of b.entry || []) workflowsOnServer.push(basicToWorkflow(e.resource));
  url = b.link?.find((l: any) => l.relation === "next")?.url;
}
const labelsInUse = new Set<string>();
for (let url: string | undefined = workflowsOnly || wikiOnly ? undefined : `Task?_elements=extension&_count=1000`; url;) {
  const b: any = await fhir("GET", url.replace(/^.*?\/fhir\/?/, ""));
  for (const e of b.entry || []) for (const x of e.resource.extension || []) if (x.url === EXT.label && x.valueCoding?.code) labelsInUse.add(x.valueCoding.code);
  url = b.link?.find((l: any) => l.relation === "next")?.url;
}
// Ask the server to generate a snapshot from each differential, then store it with the
// snapshot, so validators that don't generate snapshots can use it too.
// Refresh only the definitions that depend on installed workflows. A fresh
// install needs the search parameters before writing its first workflow.
const selected = definitions(workflowsOnServer, { wikiOnly, workflowsOnly, labelsInUse });
for (const r of selected) {
  if (r.resourceType === "StructureDefinition") {
    await fhir("PUT", `StructureDefinition/${r.id}`, r);
    const withSnap = await fhir("POST", "StructureDefinition/$snapshot", { resourceType: "Parameters", parameter: [{ name: "definition", resource: r }] });
    (r as any).snapshot = withSnap.snapshot;
  }
  await fhir("PUT", `${r.resourceType}/${r.id}`, r);
  console.log(`${r.resourceType}/${r.id}`);
}
console.log(`${selected.length} conformance resources ok`);
