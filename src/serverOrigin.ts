// Shared by the server, native loopback writer and offline migration checks.
// The canonical FHIR base comes from host configuration, never request headers.
export const PUBLIC_URL = process.env.PUBLIC_URL ?? "https://stoke.exe.xyz";
export const FHIR_BASE = PUBLIC_URL + "/fhir";
