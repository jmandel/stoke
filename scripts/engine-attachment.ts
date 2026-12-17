import { strict as assert } from "node:assert";
import type { SQL } from "bun";

export async function attachmentJourney(root: string, db: SQL) {
  const parent = "Task/feedback";
  const bytes = Buffer.from("section,decision\r\ntime zone,include offset\r\n");
  const post = async (resource: any, as = "drew") =>
    fetch(root + "/fhir/" + resource.resourceType, {
      method: "POST",
      headers: {
        "x-stoke-acting-as": as,
        "content-type": "application/fhir+json",
      },
      body: JSON.stringify(resource),
    });
  const upload = await post({
    resourceType: "Binary",
    contentType: "application/octet-stream",
    securityContext: { reference: parent },
    data: bytes.toString("base64"),
  });
  assert.equal(upload.status, 201, upload.ok ? undefined : await upload.text());
  const binary: any = await upload.json();
  assert.ok(binary.id);
  assert.equal(binary.data, undefined);
  const url = "/fhir/Binary/" + binary.id;
  const [stored] = await db`select body from revision where key=${
    "Binary/" + binary.id
  } and version=1`;
  assert.equal(JSON.parse(stored.body).data, bytes.toString("base64"));
  const document = {
    resourceType: "DocumentReference",
    status: "current",
    context: { related: [{ reference: parent }] },
    content: [
      { attachment: { title: "decisions.csv", contentType: "text/csv", url } },
    ],
  };
  assert.equal((await post(document, "sam")).status, 403);
  const attached = await post(document);
  assert.equal(
    attached.status,
    201,
    attached.ok ? undefined : await attached.text()
  );
  const recorded: any = await attached.json();
  assert.equal(recorded.content[0].attachment.size, bytes.length);
  for (const suffix of ["", "/_history/1"]) {
    const download = await fetch(root + url + suffix);
    assert.equal(download.status, 200);
    assert.equal(
      download.headers.get("content-type"),
      "application/octet-stream"
    );
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  }
  console.log(
    "Verified attachment ownership, inline PostgreSQL storage and byte-exact versioned downloads"
  );
}
