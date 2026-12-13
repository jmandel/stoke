// Run the real CLI in a child process. All fetch calls stay inside this mock.
// The parent supplies only synthetic records and export files for this test.
import assert from "node:assert/strict";
import { join } from "node:path";

const { records, concurrent } = await Bun.stdin.json();
const file = join(process.argv[process.argv.indexOf("--export") + 1], "mock.json");
const transactions: string[][] = [];
const save = () => Bun.write(file, JSON.stringify({ records, transactions }));
await save();
globalThis.fetch = (async (input: string, init: RequestInit) => {
  const url = new URL(input);
  assert.equal(url.origin, "http://127.0.0.1:0");
  assert(url.pathname.startsWith("/fhir/"));
  const ref = url.pathname.slice(6);
  if (init.method === "GET") {
    if (ref.includes("/")) return records[ref] ? Response.json(records[ref]) : new Response(null, { status: 404 });
    const entry = Object.keys(records)
      .filter((k) => k.startsWith(ref + "/"))
      .map((k) => ({ resource: records[k] }));
    return Response.json({ resourceType: "Bundle", type: "searchset", entry, total: entry.length });
  }
  assert.equal(init.method, "POST");
  assert.equal(ref, "");
  const bundle = JSON.parse(String(init.body));
  assert.equal(bundle.type, "transaction");
  if (concurrent && bundle.entry.some((e: any) => e.request.url === concurrent.url)) {
    // A person publishes after planning, before the importer commits.
    records[concurrent.url] = concurrent.page;
    await save();
  }
  // Check all preconditions before applying any writes.
  for (const { request } of bundle.entry) {
    const old = records[request.url];
    if (old && request.ifMatch !== `W/"${old.meta.versionId}"`) {
      assert.equal(request.ifMatch, 'W/"1"');
      return Response.json({ resourceType: "OperationOutcome" }, { status: 412 });
    }
  }
  transactions.push(bundle.entry.map((e: any) => e.request.url));
  for (const { request, resource } of bundle.entry) {
    if (request.method === "POST" && request.url === "Provenance") continue;
    assert.equal(request.method, "PUT");
    const versionId = String(Number(records[request.url]?.meta.versionId ?? 0) + 1);
    records[request.url] = { ...resource, meta: { versionId } };
  }
  await save();
  return Response.json({ resourceType: "Bundle", type: "transaction-response" });
}) as typeof fetch;
await import("../port-confluence");
