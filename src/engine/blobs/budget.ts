import type { TransactionSQL } from "bun";
import { isSubsetted, parseRevision, subsettedTag } from "../wire";
import { binaryReceipt } from "./pointer";

// A search or history page can list a thousand files, and each can be several
// megabytes. Send file contents up to this total, and only the metadata of the
// rest, tagged SUBSETTED. One file always fits: an upload is at most 5 MiB,
// about 7 MiB as base64. Binary/<id> still returns any file in full.
export const bundleBinaryBytes = 8 * 1024 * 1024;
// A stored file smaller than this costs no more than its metadata.
const cutBytes = 4096;

/**
 * Select `v.body`, replaced by its first characters once the files before it on the page
 * fill the budget. PostgreSQL knows the length of a stored body without reading it, so
 * files past the budget never leave the database. Reads `cut` with `pageBody`.
 */
export function boundedBodies(tx: TransactionSQL, order: any) {
  const past = tx`(v.key like 'Binary/%' and octet_length(v.body)>${cutBytes} and
    sum(case when v.key like 'Binary/%' then octet_length(v.body) else 0 end) over (order by ${order}
      rows between unbounded preceding and current row)>${bundleBinaryBytes})`;
  return tx`case when ${past} then left(v.body,${cutBytes}) else v.body end as body,
    case when ${past} then v.recorded end as cut_at, v.version as cut_version`;
}

const subsetted = (r: any) => {
  if (isSubsetted(r)) return r;
  return { ...r, meta: { ...r.meta, tag: [...(r.meta?.tag ?? []), { ...subsettedTag }] } };
};

/** Parse a row of `boundedBodies`. A file cut short keeps what precedes its data, and its version. */
export function boundedBinary(row: { key: string; body: string; cut_at?: Date | null; cut_version: number }): any | undefined {
  if (!row.cut_at) return;
  const end = row.body.search(/,\s*"data"\s*:/);
  let stored: any = {};
  try {
    if (end > 0) stored = parseRevision(row.body.slice(0, end) + "}");
  } catch {}
  return subsetted({
    ...stored,
    resourceType: "Binary",
    id: row.key.slice("Binary/".length),
    meta: { ...stored.meta, versionId: String(row.cut_version), lastUpdated: row.cut_at.toISOString() },
  });
}

/** Leave out the contents of a Binary that is already in memory, or is still a file. */
export const withoutData = (resource: any) => subsetted(binaryReceipt(resource));
