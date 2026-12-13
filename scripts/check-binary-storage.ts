import assert from "node:assert/strict";
const [mode, action] = Bun.argv.slice(2);
if (!["disk", "rustfs"].includes(mode) || !["seed", "read"].includes(action))
  throw Error("Expected disk|rustfs seed|read");
const root = "http://127.0.0.1:" + (mode === "disk" ? 18271 : 18273) + "/fhir/";
const mime = "application/fhir+json";
async function call(path: string, body?: any) {
  const r = await fetch(root + path, {
    method: body ? (path ? "PUT" : "POST") : "GET",
    headers: { accept: mime, "content-type": mime },
    body: body && JSON.stringify(body),
  });
  const json = await r.json();
  if (!r.ok) throw Error(path + " " + JSON.stringify(json).slice(0, 340));
  return json;
}
console.log(mode, (await call("metadata")).software);
const data = Buffer.alloc(64017, 94);
const page = "Composition/stoke-lab",
  binary = "Binary/stoke-file",
  doc = "DocumentReference/stoke-document";
if (action === "seed") {
  await call(page, {
    resourceType: "Composition",
    id: "stoke-lab",
    title: "BinaryLabMinutes",
    status: "final",
    date: "2026-01-01",
    type: { text: "minutes" },
    author: [{ display: "Storage test" }],
  });
  // Stoke sends creates in a transaction so Provenance can refer to the assigned ID.
  const fullUrl = "urn:uuid:" + crypto.randomUUID();
  const tx = await call("", {
    resourceType: "Bundle",
    type: "transaction",
    entry: [
      {
        fullUrl,
        resource: {
          resourceType: "Binary",
          data: data.toString("base64"),
          contentType: "application/octet-stream",
          securityContext: { reference: page },
        },
        request: { method: "POST", url: "Binary" },
      },
      {
        resource: {
          resourceType: "Provenance",
          recorded: new Date().toISOString(),
          target: [{ reference: fullUrl }],
          agent: [{ who: { display: "Lab" } }],
        },
        request: { method: "POST", url: "Provenance" },
      },
    ],
  });
  const created = tx.entry[0].response.location.split("/_history/")[0];
  assert.match(created, /^Binary\/[A-Za-z0-9.-]+$/);
  const uploaded = await call(created);
  assert.equal(uploaded.data, data.toString("base64"));
  assert.equal(uploaded.securityContext.reference, page);
  assert(
    uploaded._data?.extension?.some((e: any) =>
      e.url.endsWith("/externalized-binary-id")
    )
  );
  await call(binary, {
    resourceType: "Binary",
    id: "stoke-file",
    contentType: "application/octet-stream",
    securityContext: { reference: page },
    data: data.toString("base64"),
  });
  await call(doc, {
    resourceType: "DocumentReference",
    id: "stoke-document",
    status: "current",
    context: { related: [{ reference: page }] },
    content: [
      {
        attachment: {
          title: "example.bin",
          size: data.length,
          url: "/fhir/" + binary,
        },
      },
    ],
  });
}
for (const path of [binary, binary + "/_history/1"]) {
  const r = await call(path);
  assert.equal(r.securityContext.reference, page);
  assert(
    r._data?.extension?.some((e: any) =>
      e.url.endsWith("/externalized-binary-id")
    )
  );
  assert.equal(r.data, data.toString("base64"));
  const raw = await fetch(root + path, {
    headers: { accept: "application/octet-stream" },
  });
  assert(raw.ok);
  assert(data.equals(Buffer.from(await raw.arrayBuffer())));
}
for (const query of [
  "related=" + page,
  "related:Composition.title=BinaryLabMinutes",
  "related:Composition.title=NoSuchPage",
]) {
  const results = await call("DocumentReference?" + query);
  const hit = results.entry?.find(
    (e: any) => e.resource.id === "stoke-document"
  );
  assert.equal(!!hit, !query.endsWith("NoSuchPage"), query);
  if (hit)
    assert.equal(hit.resource.content[0].attachment.url, "/fhir/" + binary);
}
console.log(
  "Raw and FHIR JSON reads, vread, linked files and chained search passed"
);
