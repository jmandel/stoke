import { EXT } from "../model";

// A shared surname or a set of initials is insufficient evidence.
function fullName(text: string) {
  const key = text.normalize("NFC").trim().toLowerCase().replace(/\s+/gu, " ");
  return /^\p{L}[\p{L}\p{M}'’-]+ (?:[\p{L}\p{M}.'’-]+ )*\p{L}[\p{L}\p{M}'’-]+$/u.test(key) ? key : "";
}
export function votePeople(directory: ReadonlyMap<string, string>) {
  const unique = new Map<string, string | null>();
  for (const [id, label] of directory) {
    const key = fullName(label);
    if (key) unique.set(key, unique.has(key) ? null : id);
  }
  return (task: any) => {
    for (const field of task.extension ?? []) {
      if (field.url !== EXT.issueField) continue;
      const parts = field.extension ?? [];
      const key = parts.find((p: any) => p.url === "key")?.valueCode;
      if (key !== "votemover" && key !== "voteseconder") continue;
      const name = parts.find((p: any) => p.url === "value")?.valueString;
      const id = name && unique.get(fullName(name));
      if (id && !parts.some((p: any) => p.url === "person"))
        parts.push({ url: "person", valueReference: { reference: "Practitioner/" + id, display: name } });
    }
  };
}
