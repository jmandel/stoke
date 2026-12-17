// Native uploads carry Binary.data in each revision. Check all versions, even
// when the current head is a tombstone. Fail closed under filtered access.
import type { SQL, TransactionSQL } from "bun";
import { checkBody } from "../generations/project";
import { serializeResource, validateResource } from "../wire";
import { BinaryFiles } from "./index";
import { digestUrl, pointer } from "./pointer";

export async function requireInlineBinaries(tx: TransactionSQL) {
  await tx`set local row_security=off`;
  const [external] = await tx`select 1 from revision where key like 'Binary/%'
    and (body::jsonb->'_data'->'extension') @> jsonb_build_array(jsonb_build_object('url',${digestUrl}::text))
    limit 1`;
  if (external)
    throw Error("File-backed Binary history requires offline migration with scripts/engine-inline-binaries.ts");
}

// Offline, after stopping all old writers. This is a storage conversion, not
// a FHIR edit. Keep the original version, timestamps, ownership and outbox.
// Binary.data and the old private digest extension have no search terms.
export function inlineBinaries(db: SQL, directory: string) {
  const files = new BinaryFiles(directory);
  return db.begin(async tx => {
    await tx`set local row_security=off`;
    await tx`lock table write_gate in share row exclusive mode`;
    // Hold off collection while verifying and converting legacy revisions.
    await tx`select pg_advisory_xact_lock_shared(1937010543,1)`;
    await tx`lock table revision in share row exclusive mode`;
    await tx`declare legacy_binary no scroll cursor for
      select key,version,body from revision where key like 'Binary/%' and body is not null
      order by key,version`;
    let converted = 0, bytes = 0;
    while (true) {
      const [row] = await tx`fetch forward 1 from legacy_binary`;
      if (!row) break;
      const stored = checkBody(row);
      if (!pointer(stored)) continue;
      const hydrated = await files.hydrate(stored);
      validateResource(hydrated);
      await tx`update revision set body=${serializeResource(hydrated)}
        where key=${row.key} and version=${row.version}`;
      converted++;
      bytes += Buffer.byteLength(hydrated.data, "base64");
    }
    await tx`close legacy_binary`;
    await requireInlineBinaries(tx);
    return { converted, bytes };
  });
}
