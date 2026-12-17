import { strict as assert } from "node:assert";
import { hostname } from "node:os";
import {
  SEARCH_PARAMS,
  searchParameter,
} from "../../src/conformance/search-params";
import { decisionFixtures } from "../../src/engine/decisions";
import { wgmSeed, runWgm, waitForRehearsalProxy } from "../engine-wgm";

assert.equal(hostname(), "wgm-private-runner");
const profile = process.argv[2];
assert(["pair", "community", "distinct", "sustained", "quarter"].includes(profile));
const upstream = "http://hapi:8080/fhir";
async function api(path: string, data?: unknown) {
  const response = await fetch(upstream + path, {
    method: data ? "POST" : "GET",
    redirect: "error",
    headers: {
      "content-type": "application/fhir+json",
      accept: "application/fhir+json",
    },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(90000),
  });
  const text = await response.text();
  if (!response.ok)
    throw Error(path + " " + response.status + " " + text.slice(0, 800));
  return JSON.parse(text);
}
async function put(resources: any[]) {
  for (let i = 0; i < resources.length; i += 100) {
    const entry = resources
      .slice(i, i + 100)
      .map((resource) => ({
        resource,
        request: {
          method: "PUT",
          url: resource.resourceType + "/" + resource.id,
        },
      }));
    const result = await api("", {
      resourceType: "Bundle",
      type: "transaction",
      entry,
    });
    assert.equal(result.entry.length, entry.length);
    assert(result.entry.every((e: any) => e.response.status.startsWith("2")));
  }
}
assert.equal((await api("/Task?_summary=count")).total, 0);
await put(SEARCH_PARAMS.map(searchParameter));
console.log("Installed", SEARCH_PARAMS.length, "Stoke SearchParameters");
const fixture = await decisionFixtures();
wgmSeed(fixture.seed);
let loaded = 0;
for (const type of [
  "Practitioner",
  "Device",
  "Basic",
  "Group",
  "Questionnaire",
  "Composition",
  "Task",
]) {
  const resources = fixture.seed.filter((r) => r.resourceType === type);
  await put(resources);
  loaded += resources.length;
  console.log("Loaded", type, resources.length);
}
assert.equal(loaded, fixture.seed.length);
assert.equal(
  (await api("/Task?tracker=Basic/tracker-fhir&_summary=count")).total,
  481
);
assert.equal(
  (await api("/Task?tracker=Basic/missing&_summary=count")).total,
  0
);
const proxy = Bun.spawn([process.execPath, "--no-env-file", "server.ts"], {
  stdout: "pipe",
  stderr: "inherit",
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    STOKE_DEMO: "1",
    STOKE_DEMO_BIND: "127.0.0.1",
    STOKE_KEEP_DRAFT_HISTORY: "1",
    STOKE_BINARY_SWEEP: "off",
    PORT: "18880",
    PUBLIC_URL: "http://127.0.0.1:18880",
    FHIR_UPSTREAM: upstream,
    SESSION_SECRET: crypto.randomUUID(),
  },
});
try {
  await waitForRehearsalProxy(proxy, upstream);
  await runWgm(proxy, profile);
} finally {
  proxy.kill();
  await proxy.exited;
}
