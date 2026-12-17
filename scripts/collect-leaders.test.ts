import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { stage, collect, readSnapshot } = require("./collect-leaders.cjs");
const input = {
  name: "A. Example",
  sourceId: "private-source-id",
  role: "Board Chair",
  image: "transient-image",
  group: "Officers",
  term: "Term ends Dec 2027",
  email: "private@example.invalid",
  badges: ["Voting Member"],
};
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const photos = new Map([[input.image, image]]);
const time = "2026-12-15T10:00:00Z";

test("leader collection separates observation identity from attributed FHIR candidates", () => {
  const { bundle, manifest } = stage([input], photos, time);
  expect(bundle.type).toBe("collection");
  const [org, person, role] = bundle.entry;
  expect(person.resource.photo[0].data).toBe(image.toString("base64"));
  expect(role.resource).toEqual({
    resourceType: "PractitionerRole",
    practitioner: { reference: person.fullUrl },
    organization: { reference: org.fullUrl },
    code: [{ text: input.role }],
  });
  expect(manifest.sources[0]).toMatchObject({
    sourceId: input.sourceId,
    term: input.term,
    fullUrl: person.fullUrl,
  });
  expect(JSON.stringify(bundle)).not.toContain(input.sourceId);
  for (const value of [input.image, input.email, input.badges[0]])
    expect(JSON.stringify([bundle, manifest])).not.toContain(value);
});

test("reject ambiguous identities, contact-shaped labels and missing or repeated portraits", () => {
  expect(() => stage([input, input], photos, time)).toThrow("identity");
  expect(() => stage([{ ...input, name: input.email }], photos, time)).toThrow("identity");
  expect(() => stage([input], new Map(), time)).toThrow("portrait");
  const oversized = Buffer.from(image);
  oversized.writeUInt32BE(100000, 16);
  for (const broken of [image.subarray(0, 8), image.subarray(0, -1), oversized]) {
    expect(() => stage([input], new Map([[input.image, broken]]), time)).toThrow("portrait");
  }
  expect(() => stage([input], new Map([[input.image, Buffer.from("not an image")]]), time)).toThrow(
    "portrait"
  );
  expect(() => stage([input, { ...input, sourceId: "another" }], photos, time)).toThrow("portrait");
});

test("raw leadership replays offline with stable references and preserves previously staged collections", () => {
  const dir = mkdtempSync(join(tmpdir(), "leadership-"));
  try {
    const filename = createHash("sha256").update(image).digest("hex") + ".png";
    const board = { source: "https://www.hl7.org/about/hl7board.cfm", observed: time,
      cards: [{ ...input, image: filename }] };
    const chairs = { source: "https://www.hl7.org/about/hl7cochairs.cfm", observed: time,
      chairs: [{ sourceId: input.sourceId, unit: "Conformance" }] };
    writeFileSync(join(dir, filename), image);
    writeFileSync(join(dir, "board.json"), JSON.stringify(board));
    writeFileSync(join(dir, "chairs.json"), JSON.stringify(chairs));
    const output = join(dir, "staged");
    collect(output, dir);
    const raw = readSnapshot(dir);
    expect(readSnapshot(output)).toEqual(raw);
    expect(raw.chairs).toEqual(chairs);
    expect(raw.bundle.entry[1].fullUrl).toMatch(/^urn:uuid:[a-f0-9-]{36}$/);
    expect(() => collect(output, dir)).toThrow("fresh");
    writeFileSync(join(dir, filename), "changed");
    expect(() => readSnapshot(dir)).toThrow("digest");
  } finally {
    rmSync(dir, { recursive: true });
  }
});
