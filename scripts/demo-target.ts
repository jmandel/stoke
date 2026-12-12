// Only these two isolated Compose projects can be seeded.
export const rehearsal = process.env.STOKE_REHEARSAL === "1";
export const demoBase = rehearsal ? "http://127.0.0.1:8197/fhir" : "http://127.0.0.1:8196/fhir";
export const demoSpaces = ["FHIRI", "FMG", "FHIR", "BRR", "CDS", "HDH", "TSC"];
