// Search metadata, never part of the writable Group.
export const restrictedResult = "https://stoke.exe.xyz/fhir/StructureDefinition/restricted-result";

// The browser can choose the audience, never the FHIR policy identifier,
// ownership scope, root, audit author or resource type.
export type SpaceAccess = {
  managers: string[];
  people: string[];
  groups: string[];
  signedIn: boolean;
  members: boolean;
  chairs: string[]; // "*" or the id of a work group
};
export type ManagedSpace = {
  id: string;
  key: string;
  name: string;
  version: number;
  visibilityLock?: string;
  policy?: SpaceAccess & { version: number };
};
export type SpaceAdministration = {
  canCreate: boolean;
  restricted: boolean;
  spaces: ManagedSpace[];
  groups: { id: string; name: string; members?: string[]; version?: number }[];
  chairUnits: { id: string; name: string }[];
};
