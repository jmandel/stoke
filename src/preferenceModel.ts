import { CS_KIND, NS } from "./model";

export const PIN = NS + "/StructureDefinition/workspace-pin";
export const validPin = (p: unknown): p is string => typeof p === "string" && (/^(space|tracker|filter|page):[a-zA-Z0-9.-]{1,64}$/.test(p) || /^issue:[A-Z][A-Z0-9_]{0,48}-[0-9]{1,14}$/.test(p));
export const pinsOf = (r: any): string[] => (r?.extension ?? []).filter((x: any) => x.url === PIN && validPin(x.valueString)).map((x: any) => x.valueString);

// Stable id within the FHIR id length limit, even for imported Practitioner ids.
export async function preferenceId(owner: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(owner));
  return "pref-" + Array.from(new Uint8Array(bytes).slice(0, 24), b => b.toString(16).padStart(2, "0")).join("");
}
export function pinResource(id: string, owner: string, pins: string[]) {
  return {
    resourceType: "Basic", id,
    code: { coding: [{ system: CS_KIND, code: "workspace-preferences" }] },
    author: {reference: "Practitioner/" + owner},
    ...(pins.length && {extension: pins.map(valueString => ({url: PIN, valueString}))}),
  };
}
