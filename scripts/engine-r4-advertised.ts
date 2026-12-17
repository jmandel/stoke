// Run with bash scripts/engine-check.sh --advertised on an empty disposable
// database. Acceptance alone does not demonstrate correct match semantics.
import { SQL } from "bun";
import { Engine, initialize } from "../src/engine/store";
import type { capability } from "../src/engine/capability";

const db = new SQL(process.env.ENGINE_TEST_DB!);
const base = "http://localhost/fhir";
const grant = { actor: "review", epoch: "1", scopes: ["public"] };
const values: Record<string, string> = {
  reference: "probe", uri: "https://example.org/probe", date: "2025-01-01",
  token: "probe", string: "probe", composite: "Practitioner/probe$true", number: "7",
  quantity: "7|http://unitsofmeasure.org|mg",
};
try {
  await initialize(db);
  const reader = new Engine(db, base);
  const metadata = await reader.handle(new Request(base + "/metadata"), grant);
  const statement = await metadata.json() as ReturnType<typeof capability>;
  const resources = statement.rest[0].resource;
  const counts: Record<string, number> = {};
  const failures = [];
  for (const { type, searchParam } of resources) {
    for (const p of searchParam) {
      const value = p.name === "_filter" ? "_id eq probe" : values[p.type];
      if (!value) throw Error("Missing sample for " + p.type);
      for (const modifier of ["", ":invalid-probe"]) {
        const params = new URLSearchParams({[p.name + modifier]: value});
        for (const method of ["GET", "POST"]) {
          const url = base + "/" + type;
          const req = method === "GET" ? new Request(url + "?" + params)
            : new Request(url + "/_search", {method, body: params});
          const response = await reader.handle(req, grant);
          const body = await response.json() as any;
          const ok = modifier
            ? response.status === 400 && body.resourceType === "OperationOutcome"
            : response.status === 200 && body.resourceType === "Bundle" && body.type === "searchset" &&
              !body.entry?.length && body.link?.some((l: any) => l.relation === "self" &&
                new URL(l.url, base).searchParams.get(p.name) === value);
          const label = [method, modifier ? "unsupported" : "plain", ok ? "ok" : "inspect"].join(" ");
          counts[label] = (counts[label] ?? 0) + 1;
          if (!ok) failures.push({type, method, params: params.toString(), status: response.status,
            detail: body.issue?.[0]?.diagnostics ?? body.link});
        }
      }
    }
  }
  console.log(JSON.stringify({resources: resources.length, counts, failures}, null, 2));
  if (!resources.length || !counts["GET plain ok"] || failures.length) process.exitCode = 1;
} finally {
  await db.close();
}
