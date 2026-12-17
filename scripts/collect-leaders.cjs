// Private review input for the community importer. Never POST this collection
// as a transaction. Existing identities require reviewed source bindings.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const pageUrl = "https://www.hl7.org/about/hl7board.cfm";
const chairsUrl = "https://www.hl7.org/about/hl7cochairs.cfm";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
// Bundle-local IDs must remain stable when replaying an identical capture.
// UUIDv5 with the URL namespace.
function uuid(name) {
  const hash = createHash("sha1")
    .update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex"))
    .update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return "urn:uuid:" + hash.toString("hex", 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}
const pngStart = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");

// Bound dimensions before decoding. Reject partial downloads even when a
// browser can display some of the image.
function portraitSize(bytes) {
  if (
    !bytes ||
    bytes.length < 57 ||
    bytes.length > 2000000 ||
    !bytes.subarray(0, pngStart.length).equals(pngStart) ||
    !bytes.subarray(-pngEnd.length).equals(pngEnd)
  )
    throw Error("Missing or incomplete PNG portrait");
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  if (!width || !height || width > 2048 || height > 2048) throw Error("Review portrait dimensions");
  return { width, height };
}

function stage(cards, photos, now) {
  const org = uuid(`${pageUrl}#${now}`);
  const entry = [{ fullUrl: org, resource: { resourceType: "Organization", name: "HL7 International" } }];
  const sources = [];
  const seen = new Set(),
    hashes = new Set();
  for (const { sourceId, image, role, name, group, term } of cards) {
    if (
      !name ||
      !role ||
      !group ||
      !sourceId ||
      seen.has(sourceId) ||
      [name, role, group, term].some((value) => value && (value.includes("@") || /\d{6}/.test(value)))
    )
      throw Error("Missing or repeated board identity");
    seen.add(sourceId);
    const bytes = photos.get(image);
    portraitSize(bytes);
    const sha256 = digest(bytes);
    if (hashes.has(sha256)) throw Error("Repeated portrait, check for placeholders");
    hashes.add(sha256);
    const fullUrl = uuid(`${org}/person/${sourceId}`),
      observation = uuid(`${org}/role/${sourceId}`);
    entry.push({
      fullUrl,
      resource: {
        resourceType: "Practitioner",
        name: [{ text: name }],
        photo: [{ contentType: "image/png", data: bytes.toString("base64"), title: "HL7 Board portrait" }],
      },
    });
    entry.push({
      fullUrl: observation,
      resource: {
        resourceType: "PractitionerRole",
        practitioner: { reference: fullUrl },
        organization: { reference: org },
        code: [{ text: role }],
      },
    });
    // An observed title and a partial end date cannot establish access.
    sources.push({ sourceId, fullUrl, observation, group, term, sha256 });
  }
  return {
    bundle: { resourceType: "Bundle", type: "collection", timestamp: now, entry },
    manifest: { source: pageUrl, observed: now, sources },
  };
}

function readSnapshot(input) {
  const file = (name) => path.join(input, name);
  const json = (name) => JSON.parse(fs.readFileSync(file(name), "utf8"));
  const chairs = json("chairs.json");
  if (!fs.existsSync(file("board.json"))) {
    // Existing private collections retain their original UUIDs and references.
    return { bundle: json("leaders.fhir.json"), manifest: json("observations.json"), chairs };
  }
  const { source, observed, cards } = json("board.json");
  if (source !== pageUrl || chairs.source !== chairsUrl || !Array.isArray(chairs.chairs) ||
      !cards?.length || !Number.isFinite(Date.parse(observed))) throw Error("Invalid leadership snapshot");
  const photos = new Map();
  for (const { image } of cards) {
    if (typeof image !== "string" || !/^[0-9a-f]{64}\.png$/.test(image)) throw Error("Invalid portrait filename");
    const bytes = fs.readFileSync(file(image));
    if (digest(bytes) + ".png" !== image) throw Error("Portrait digest mismatch");
    photos.set(image, bytes);
  }
  return { ...stage(cards, photos, observed), chairs };
}

function collect(output, input) {
  if (!output || fs.existsSync(output))
    throw Error("Supply a fresh private directory outside the repository");
  const parent = fs.realpathSync(path.dirname(path.resolve(output)));
  const repo = fs.realpathSync(path.resolve(__dirname, ".."));
  if (parent === repo || parent.startsWith(repo + path.sep))
    throw Error("Keep private output outside the repository");
  const config = require("../deploy/ingestion.json").exports;
  const root = process.env.STOKE_EXPORTS || path.resolve(__dirname, "..", config.root);
  const { bundle, manifest, chairs } = readSnapshot(input || path.resolve(root, config.board));
  fs.mkdirSync(output, { mode: 0o700 });
  const write = (name, data) => fs.writeFileSync(path.join(output, name), JSON.stringify(data), {
    flag: "wx", mode: 0o600,
  });
  write("chairs.json", chairs);
  write("observations.json", manifest);
  write("leaders.fhir.json", bundle);
}
module.exports = { stage, collect, readSnapshot };
if (require.main === module) collect(process.argv[2], process.argv[3]);
