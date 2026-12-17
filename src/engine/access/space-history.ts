import type { SQL } from "bun";
import { localBasePrefix } from "../search/traversal";
import { instanceAddress } from "../wire/address";

// One offline pass for databases populated before exact version checks.
// Historical incoming links matter even if later revisions remove them.
// Run as owner on a frozen snapshot with the serving FHIR base.
export async function checkSpaceHistory(db: SQL, base?: string) {
  const prefix = localBasePrefix(base);
  await db.begin(async tx => {
    await tx`set transaction read only`;
    await tx`set local row_security=off`;
    // Stream only Group history addresses. Do not load resource bodies in Bun.
    await tx`declare space_links no scroll cursor for select x.ref from revision r
      cross join lateral jsonb_array_elements_text(
        jsonb_path_query_array(r.body::jsonb,'lax $.**.reference','{}',true)
      ) x(ref)
      where r.scope <> 'authority' and x.ref ~ '(^|/)Group/[A-Za-z0-9.-]+/_history/[0-9]+$'`;
    for (;;) {
      const batch = await tx`fetch forward 256 from space_links`;
      if (!batch.length) break;
      for (const { ref } of batch) {
        const local = prefix && ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
        if (local.startsWith("Group/") && !instanceAddress.test(local))
          throw Error("Noncanonical space history link. Reconcile before enabling visibility changes.");
      }
    }
    await tx`close space_links`;
  });
}
