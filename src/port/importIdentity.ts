import { createHash } from "node:crypto";

// Imported usernames are sometimes email addresses. Keep them in the source
// lookup only. Slugifying one would still publish most of the address.
export function importIdentity(publicSeed: boolean) {
  const masked = (value?: string) => publicSeed && !!value && /@|%40/i.test(value);
  const label = (value: string) => {
    if (!masked(value)) return value;
    const key = value.trim().toLowerCase().replaceAll("%40", "@");
    return "member-" + createHash("sha256").update("stoke-account:" + key).digest("hex").slice(0, 24);
  };
  return { masked, label };
}
export const account = importIdentity(process.env.STOKE_SPACES === "public");
