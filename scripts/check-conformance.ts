// Read-only local rehearsal. The only POSTs are FHIR $validate operations.
// Never emit issue bodies, label values or diagnostics containing input data.
import { catalog } from "../src/conformance/catalog";
import { activeOperations } from "../src/conformance/operations";
import { definitions } from "../src/conformance/definitions";
import { NS, CS_KIND, basicToWorkflow } from "../src/model";
import { check } from "./reference";
import { describeAnalytics } from "../src/analytics/server";

type Read = (path: string, body?: unknown) => Promise<any>;
const expect = (ok: unknown, message: string) => {
  if (!ok) throw Error(message);
};
export function localReader(origin: string): Read {
  const url = new URL(origin);
  expect(
    /^http:$/.test(url.protocol) &&
      url.hostname === "127.0.0.1" &&
      url.pathname === "/" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    "Use the origin of a local Stoke proxy at http://127.0.0.1:PORT"
  );
  return async (path, body) => {
    const result = await fetch(url.origin + path, {
      redirect: "error",
      method: body ? "POST" : "GET",
      headers: {
        accept: "application/fhir+json",
        "cache-control": "no-store",
        ...(body ? { "content-type": "application/fhir+json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(45000),
    });
    expect(result.ok || (body && [400, 422].includes(result.status)), path.split("?")[0] + " HTTP " + result.status);
    return path === "/llms-full.txt" ? result.text() : result.json();
  };
}
export function compareOperations(cs: any, guide: string, demo: boolean, analytics: boolean) {
  expect(
    cs.resourceType === "CapabilityStatement" && cs.fhirVersion === "4.0.1" && cs.software?.name === "Stoke",
    "Expected Stoke R4 metadata"
  );
  const rest = cs.rest.find((r: any) => r.mode === "server");
  const expected = activeOperations(demo).map((o) => ({
    name: o.code,
    definition: o.url,
    base: o.resource?.[0] ?? "system",
  }));
  const sql: any = {};
  if (analytics) {
    describeAnalytics(sql);
    for (const op of sql.operation) expected.push({ ...op, base: "system" });
  }
  const advertised = [
    ...(rest.operation ?? []).map((o: any) => ({ ...o, base: "system" })),
    ...rest.resource.flatMap((r: any) => (r.operation ?? []).map((o: any) => ({ ...o, base: r.type }))),
  ];
  for (const op of expected) {
    expect(
      advertised.filter((o) => o.name === op.name && o.definition === op.definition && o.base === op.base).length === 1,
      "Missing or duplicate " + op.base + " $" + op.name
    );
    expect(new RegExp("\\$" + op.name + "(?![a-z-])").test(guide), "Missing guide entry for $" + op.name);
  }
  for (const op of advertised)
    expect(
      op.name === "validate" ||
        expected.some((e) => e.name === op.name && e.base === op.base && e.definition === op.definition),
      "Unexpected operation $" + op.name
    );
  for (const [base, profiles] of [
    ["Task", ["issue"]],
    ["Basic", ["tracker", "workflow", "field-set"]],
  ] as const) {
    const resource = rest.resource.find((r: any) => r.type === base);
    expect(
      resource?.operation?.some((o: any) => o.name === "validate"),
      base + " validation is missing"
    );
    for (const profile of profiles)
      expect(
        resource.supportedProfile?.includes(NS + "/StructureDefinition/" + profile),
        "Missing supportedProfile " + profile
      );
  }
  return expected.length;
}

export function compareArtifact(r: any, live: any) {
  const path = r.resourceType + "/" + r.id;
  const fragment = r.resourceType === "CodeSystem" && r.content === "fragment";
  const skip = new Set(["meta", "text", ...(fragment ? ["concept", "count"] : [])]);
  for (const key of new Set([...Object.keys(r), ...Object.keys(live)])) {
    if (skip.has(key) || (key === "snapshot" && r.resourceType === "StructureDefinition")) continue;
    expect(Bun.deepEquals(r[key], live[key]), path + " differs at " + key);
  }
  if (r.resourceType === "StructureDefinition") expect(live.snapshot?.element?.length > 0, path + " has no snapshot");
}
async function validate(read: Read, r: any, profile: string, negative = false) {
  const body = negative ? { ...r, identifier: undefined } : r;
  const result = await read("/fhir/" + r.resourceType + "/$validate?profile=" + encodeURIComponent(profile), body);
  expect(
    result.resourceType === "OperationOutcome" && result.issue?.length,
    "Missing validation outcome for " + profile
  );
  const errors = result.issue.filter((i: any) => i.severity === "error" || i.severity === "fatal");
  if (negative)
    expect(
      errors.some((i: any) => i.diagnostics?.includes(profile) && i.diagnostics?.includes("identifier")),
      "Invalid copy did not fail the profile identifier constraint for " + profile
    );
  else
    expect(
      !errors.length,
      r.resourceType + "/" + r.id + " failed validation against " + profile + " (" + errors.length + " errors)"
    );
  return result.issue.filter((i: any) => i.severity === "warning").length;
}
export async function verify(read: Read, demo: boolean, analytics: boolean) {
  const c = catalog();
  check(c);
  const n = compareOperations(await read("/fhir/metadata"), await read("/llms-full.txt"), demo, analytics);
  console.log(n + " operations advertised and documented");
  // On HAPI 9 a direct OperationDefinition read may address built-in handlers.
  // Verify persisted definitions separately from Stoke's canonical routes.
  const ops = activeOperations(demo);
  const installed = await read("/fhir/OperationDefinition?_count=100&_id=" + ops.map((o) => o.id).join(","));
  for (const op of ops) {
    const stored = installed.entry?.find((e: any) => e.resource.id === op.id)?.resource;
    expect(stored, "Missing stored " + op.id);
    compareArtifact(op, stored);
  }
  const observed = new Map<string, any>();
  let checked = 0;
  for (const [path, r] of c.byPath) {
    if (r.resourceType === "OperationDefinition" && !ops.some((o) => o.id === r.id)) continue;
    const actual = await read("/fhir/" + path);
    compareArtifact(r, actual);
    if (r.resourceType === "CodeSystem" && r.content === "fragment") observed.set(r.url, actual);
    checked++;
  }
  console.log(checked + " installed definitions checked, including " + ops.length + " stored OperationDefinitions");
  let trackers: any[] = [];
  for (const id of ["tracker", "workflow", "field-set", "issue"]) {
    const profile = NS + "/StructureDefinition/" + id;
    const samples: any[] = [];
    if (id === "issue") {
      for (const tracker of trackers) {
        const b = await read("/fhir/Task?tracker=Basic/" + tracker.id + "&_count=1&_sort=_id");
        if (b.entry?.length) samples.push(b.entry[0].resource);
      }
    } else {
      const b = await read("/fhir/Basic?_count=100&_sort=_id&code=" + encodeURIComponent(CS_KIND + "|" + id));
      expect(!b.link?.some((l: any) => l.relation === "next"), "Incomplete sample for " + id);
      samples.push(...(b.entry ?? []).map((e: any) => e.resource));
      if (id === "tracker") trackers = samples;
    }
    expect(samples.length, "No sample for " + id);
    if (id === "workflow") {
      const generated = definitions(samples.map(basicToWorkflow));
      for (const def of generated.filter(
        (r) => r.resourceType === "CodeSystem" && r.content === "fragment" && r.id !== "label"
      )) {
        const present = new Set(observed.get(def.url)?.concept?.map((x: any) => x.code));
        expect(
          def.concept.every((x: any) => present.has(x.code)),
          "Installed workflow code missing from " + def.id
        );
      }
    }
    let warnings = 0;
    for (const r of samples) warnings += await validate(read, r, profile);
    await validate(read, samples[0], profile, true);
    console.log(id + ": " + samples.length + " valid, " + warnings + " warnings, missing identifier rejected");
  }
}
if (import.meta.main) {
  const [origin, ...flags] = process.argv.slice(2);
  if (!origin || flags.some((f) => !["--demo", "--analytics"].includes(f)))
    throw Error("Usage: bun scripts/check-conformance.ts http://127.0.0.1:PORT [--demo] [--analytics]");
  await verify(localReader(origin), flags.includes("--demo"), flags.includes("--analytics"));
}
