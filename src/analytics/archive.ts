// A bounded FHIR NDJSON archive. Only the demo importer can create these
// DocumentReferences. A List switches the complete set atomically.
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { NS } from "../model";
export const seedId = "stoke-activity-seed-v1";
export const tag = { system: NS + "/CodeSystem/activity-simulation", code: "simulated" };
export function chunk(records: string[]) {
  const data = gzipSync(records.join("\n") + "\n", { level: 3 });
  const id = seedId + "-" + createHash("sha256").update(data).digest("hex").slice(0, 32);
  return {
    resourceType: "DocumentReference",
    id,
    meta: { tag: [tag] },
    status: "current",
    description:
      "Synthetic activity backstory for the Stoke demo. Gzipped R4 AuditEvent NDJSON. No observed visitor data.",
    content: [
      {
        attachment: {
          contentType: "application/gzip",
          title: id + ".ndjson.gz",
          size: data.length,
          data: data.toString("base64"),
        },
      },
    ],
  };
}
export function* events(doc: any) {
  const a = doc.content?.[0]?.attachment;
  if (a?.contentType !== "application/gzip") throw Error("Missing activity archive attachment");
  const bytes = Buffer.from(a.data, "base64");
  if (doc.id !== seedId + "-" + createHash("sha256").update(bytes).digest("hex").slice(0, 32))
    throw Error("Activity archive checksum mismatch");
  for (const row of gunzipSync(bytes, { maxOutputLength: 24000000 }).toString().trimEnd().split("\n")) {
    const event = JSON.parse(row);
    if (
      event.resourceType !== "AuditEvent" ||
      event.meta?.tag?.[0]?.code !== "simulated" ||
      event.meta?.tag?.[1]?.code !== "synthetic"
    )
      throw Error("Unexpected activity archive content");
    yield event;
  }
}

// HAPI may keep attachment bytes outside PostgreSQL. A versioned read
// retrieves the exact document seen by the snapshot, even during a refresh.
export async function activityDocument(doc: any, readVersion: (path:string) => Promise<any>) {
  if (doc.content?.[0]?.attachment?.data) return doc;
  const version = doc.meta?.versionId;
  if (!doc.id?.startsWith(seedId+"-") || !/^[a-f0-9]{32}$/.test(doc.id.slice(seedId.length+1)) ||
      !/^[0-9]+$/.test(version)) throw Error("Invalid activity archive reference");
  const record = await readVersion("DocumentReference/"+doc.id+"/_history/"+version);
  if (record.resourceType !== "DocumentReference" || record.id !== doc.id ||
      record.meta?.versionId !== version || record.meta.security?.length ||
      record.status !== "current" || !record.content?.[0]?.attachment?.data)
    throw Error("Unavailable activity archive version");
  return record;
}
