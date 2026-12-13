// Shared R4 representation of saved SQLQuery artifacts. Rebuild from approved
// fields on write so a report can't introduce external attachment references.
export const ig = "http://hl7.org/fhir/uv/sql-on-fhir";
export const sqlProfile = ig + "/StructureDefinition/SQLQuery";
export function reportLibrary(title: string, sql: string, dependencies: { name: string; canonical: string }[] = []) {
  const bytes = new TextEncoder().encode(sql);
  return {
    resourceType: "Library",
    status: "active",
    title,
    meta: { profile: [sqlProfile] },
    type: { coding: [{ system: ig + "/CodeSystem/LibraryTypesCodes", code: "sql-query" }] },
    relatedArtifact: dependencies
      .filter((d) => new RegExp("\\b" + d.name + "\\b", "i").test(sql))
      .map((d) => ({ type: "depends-on", label: d.name, resource: d.canonical })),
    content: [
      {
        contentType: "application/sql",
        data: btoa(Array.from(bytes, (x) => String.fromCharCode(x)).join("")),
        extension: [{ url: ig + "/StructureDefinition/sql-text", valueString: sql }],
      },
    ],
  };
}
export function savedSql(r: any): string | undefined {
  if (
    r?.resourceType !== "Library" ||
    !r.meta?.profile?.includes(sqlProfile) ||
    r.status !== "active" ||
    r.content?.length !== 1 ||
    r.content[0]?.contentType !== "application/sql" ||
    !r.content[0].data
  )
    return;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(r.content[0].data), (c) => c.charCodeAt(0))
    );
    const duplicate = r.content[0].extension?.find((e: any) => e.url === ig + "/StructureDefinition/sql-text");
    if (!duplicate || duplicate.valueString === text) return text;
  } catch {}
}
