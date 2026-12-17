// FHIR kept its GForge item numbers when moving to Jira. Other projects
// also used GForge, so the number alone is insufficient.
export function gforgeIssue(href: string) {
  if (!/^https?:\/\/gforge\.hl7\.org\/gf\/project\/fhir\/tracker\/?\?/i.test(href)) return;
  const params = new URL(href.replaceAll("&amp;", "&")).searchParams;
  const ids = params.getAll("tracker_item_id");
  if (ids.length === 1 && /^[1-9]\d{0,8}$/.test(ids[0])) return "FHIR-" + ids[0];
}
