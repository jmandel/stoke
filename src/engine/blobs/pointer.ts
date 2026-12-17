import { NS } from "../../model";

// Private representation attached only to the data primitive. Preserve any
// other primitive extensions when the Binary is hydrated for a FHIR reader.
export const digestUrl = NS + "/StructureDefinition/engine-binary-sha256";

export function pointer(r: any): string | undefined {
  if (r?.resourceType !== "Binary") return;
  const refs = r._data?.extension?.filter((e: any) => e.url === digestUrl);
  if (!refs?.length) return;
  const hash = refs[0].valueString;
  if (
    refs.length !== 1 ||
    typeof hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    r.data !== undefined
  )
    throw Error("Invalid stored Binary reference");
  return hash;
}

export function binaryReceipt(resource: any) {
  if (resource?.resourceType !== "Binary") return resource;
  if (!pointer(resource)) {
    const { data, ...receipt } = resource;
    return receipt;
  }
  const r = { ...resource, _data: { ...resource._data } };
  r._data.extension = r._data.extension.filter((e: any) => e.url !== digestUrl);
  if (!r._data.extension.length) delete r._data.extension;
  if (!Object.keys(r._data).length) delete r._data;
  return r;
}
