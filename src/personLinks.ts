// Only publish explicitly supplied profile URLs. A login, email address or
// similar spelling on a social network is insufficient evidence.
export function profileLink(value: unknown) {
  if (typeof value !== "string") return;
  if (/^https:\/\/github\.com\/[a-z0-9-]{1,39}\/?$/i.test(value)) return { label: "GitHub", href: value };
  if (/^https:\/\/(?:www\.)?linkedin\.com\/in\/[a-z0-9_-]+\/?$/i.test(value))
    return { label: "LinkedIn", href: value };
}

// This extension is returned only by the reviewed profile overlay.
export const profileDestination = "https://stoke.exe.xyz/fhir/StructureDefinition/profile-destination";
