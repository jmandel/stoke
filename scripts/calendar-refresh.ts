import { createHash } from "node:crypto";
import { NS } from "../src/model";
import { fromAppointment } from "../src/calendar/model";
import { directory } from "../src/calendar/store";

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Row = {
  id: number;
  group_id: number;
  group_name: string;
  listserv: string;
  title: string;
  start_et: string;
  minutes: number;
  status: string;
};
export function verifyProof(
  rows: Row[],
  ids: number[],
  proof?: { idHash: string; sha256: string; seriesHash?: string },
  runs: unknown[] = []
) {
  const selected = new Set(ids);
  const tuples = rows
    .filter((r) => selected.has(r.id))
    .map((r) => [
      r.id,
      r.group_id,
      r.group_name,
      r.listserv,
      r.title,
      r.start_et,
      r.minutes,
      r.status,
    ]);
  if (
    !proof ||
    !ids.length ||
    tuples.length !== ids.length ||
    hash(ids) !== proof.idHash ||
    hash(tuples) !== proof.sha256 ||
    ((runs.length > 0 || proof.seriesHash !== undefined) &&
      hash(runs) !== proof.seriesHash)
  )
    throw Error(
      "Missing or stale public calendar proof. Run calls:refresh before importing."
    );
}

const marker = NS + "/StructureDefinition/calendar-source-sha256";
export const importedId = (id: string) => /^hl7-(?:call|series)-/.test(id);
function content(resource: any) {
  // Only examine public import metadata. A changed private envelope requires
  // checking the original public version without decrypting any local content.
  if (
    resource?.extension?.some(
      (e: any) => e.url === NS + "/StructureDefinition/calendar-private"
    )
  )
    return null;
  const call = fromAppointment(resource, "");
  if (
    !call ||
    (call.isTemplate
      ? !/^hl7-series-\d+$/.test(call.id)
      : !call.source || resource.id !== "hl7-call-" + call.source)
  )
    return null;
  const { version, updated, ...values } = call;
  const original = resource.extension.find((x: any) =>
    x.url.endsWith("/calendar-source-minutes")
  )?.valueInteger;
  return {
    publicText: hash([call.owner, call.ownerName, call.list, call.title]),
    fingerprint: hash([values, original]),
  };
}
export function stamp(resource: any) {
  const fields = content(resource);
  if (!fields) throw Error("Invalid source appointment");
  resource.extension.push({ url: marker, valueString: fields.fingerprint });
  return resource;
}

export async function reconcile(
  resources: any[],
  info: any,
  existing: any[],
  catalog: any,
  get: (path: string) => Promise<any>
) {
  const desired = new Map(resources.map((r) => [r.id, r]));
  const versions = new Map<string, string>();
  const updates: any[] = [];
  let withdrawn = 0,
    changedText = 0,
    keptLocal = 0,
    unchanged = 0;
  for (const old of existing) {
    if (!importedId(old.id)) continue;
    const next = desired.get(old.id);
    if (!next) {
      withdrawn++;
      continue;
    }
    desired.delete(old.id);
    const current = content(old);
    const saved = old.extension?.find(
      (e: any) => e.url === marker
    )?.valueString;
    const local =
      !current ||
      (saved ? current.fingerprint !== saved : old.meta?.versionId !== "1");
    const before = local
      ? content(await get("Appointment/" + old.id + "/_history/1"))
      : current;
    const after = content(next)!;
    if (before?.publicText !== after.publicText) changedText++;
    else if (local) keptLocal++;
    else if (current!.fingerprint === after.fingerprint) unchanged++;
    else {
      if (!old.meta?.versionId) throw Error("Missing version for import");
      versions.set(next.id, old.meta.versionId);
      updates.push(next);
    }
  }
  const prior = directory(catalog, []);
  const hosts = directory(info, []);
  const withdrawnHosts = prior.owners.filter((o) => {
    const next = hosts.owners.find((n) => n.id === o.id);
    return (
      !next ||
      next.name !== o.name ||
      o.lists?.some((l) => !next.lists?.includes(l))
    );
  }).length;
  if (catalog) {
    if (!catalog.meta?.versionId) throw Error("Missing directory version");
    versions.set(info.id, catalog.meta.versionId);
  }
  return {
    pending: [...desired.values(), ...updates],
    versions,
    catalogChanged: hash(prior) !== hash(hosts),
    resetRequired: Boolean(withdrawn || changedText || withdrawnHosts),
    stats: {
      added: desired.size,
      updated: updates.length,
      keptLocal,
      unchanged,
      withdrawn,
      changedText,
      withdrawnHosts,
    },
  };
}
