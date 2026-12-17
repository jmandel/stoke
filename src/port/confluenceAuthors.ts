import { createHash } from "node:crypto";

// A display name or username can change or be shared. Only a user key from
// this Confluence instance can establish an author's local account.
export const confluenceKeySystem = "https://confluence.hl7.org/user-key";

export function confluenceAccounts(people: Iterable<any>) {
  const accounts = new Map<string, any | null>();
  for (const p of people) {
    if (p.resourceType !== "Practitioner" || !/^[A-Za-z0-9.-]{1,64}$/.test(p.id ?? "") ||
        p.id === "." || p.id === ".." || p.implicitRules || p.modifierExtension) continue;
    const ids = (p.identifier ?? []).filter((i: any) => i.system === confluenceKeySystem);
    for (const { value } of ids) {
      if (typeof value !== "string" || !value.trim()) continue;
      accounts.set(value, ids.length === 1 && !accounts.has(value) ? p : null);
    }
  }
  return accounts;
}

export const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const namePin = (name: string) => sha(name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase());

export type SourceEdit = { date: string; author?: string; display?: string };
export type AuthorEvidence = {
  edits: Record<string, SourceEdit>;
  pages: Record<string, { space: string; current: string; creator?: string }>;
  reviewed: Record<string, { target: string; name: string; correctedFrom?: string }>;
};
