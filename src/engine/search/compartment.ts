import { parametersFor } from "../metadata";
import { SearchError } from "./traversal";

export const practitionerCompartmentUrl =
  "http://hl7.org/fhir/CompartmentDefinition/practitioner";

// Official HL7 FHIR R4 Practitioner CompartmentDefinition resource mappings.
// Expose a resource type in this build's compartment ONLY when every required
// R4 linkage parameter for that type is installed in this build's registry.
// - DocumentReference is omitted because R4 Practitioner compartment includes
//   `authenticator`, which is not verified/installed in the default build.
// - Task is intentionally omitted because base FHIR R4 Practitioner compartment
//   does not include Task.
// - Stoke spaces (Group) are NOT FHIR compartments and never confer visibility.
const verifiedPractitionerLinks: Readonly<Record<string, readonly string[]>> = {
  Appointment: ["actor"],
  Basic: ["author"],
  Communication: ["sender", "recipient"],
  Composition: ["subject", "author", "attester"],
  Group: ["member"],
  List: ["source"],
  Practitioner: ["_id"],
  PractitionerRole: ["practitioner"],
  Provenance: ["agent"],
  QuestionnaireResponse: ["author", "source"],
};

export const practitionerCompartmentParams: Readonly<Record<string, readonly string[]>> =
  Object.freeze(
    Object.fromEntries(
      Object.entries(verifiedPractitionerLinks).filter(([type, codes]) => {
        const installed = new Set(parametersFor(type).map((p) => p.code));
        return codes.every((code) => installed.has(code));
      })
    )
  );

export const practitionerCompartmentTypes = Object.keys(practitionerCompartmentParams).sort();

export type CompartmentScope = {
  type: "Practitioner";
  id: string;
  member: string; // resource type name or "*"
};

const compartmentRoute = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})\/([A-Z][A-Za-z]+|\*)$/;

// Parse a relative compartment search path (<Compartment>/<id>/<Type|*>) without /_search.
// Returns undefined for non-compartment paths (e.g. Type, Type/id, Type/id/_history).
// Throws 400 SearchError for unsupported compartment types or unsupported member types.
export function parseCompartmentPath(path: string): CompartmentScope | undefined {
  const m = compartmentRoute.exec(path);
  if (!m) return undefined;
  const [, compType, id, member] = m;
  if (compType !== "Practitioner") {
    throw new SearchError(`Unsupported compartment: ${compType}`);
  }
  if (member !== "*" && !Object.hasOwn(practitionerCompartmentParams, member)) {
    throw new SearchError(
      `Resource type ${member} is not exposed in the Practitioner compartment`
    );
  }
  return { type: "Practitioner", id, member };
}
