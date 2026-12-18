// Default R4 FHIRPath model for dev mode.
// In production browser builds, browserFhirpathPlugin replaces this module with
// a compact pruned R4 context (all datatypes + Stoke workspace resources).
import r4 from "fhirpath/fhir-context/r4";
export default r4;
