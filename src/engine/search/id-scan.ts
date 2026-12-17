import type { TransactionSQL } from "bun";
import type { Hit } from "./hits";
import { SearchError } from "./traversal";

// A resource key and its owner are immutable. Its revisions are append-only.
// This is sufficient to reconstruct an unfiltered type scan, including the
// original sort position. Mutable search terms do not have that property.
export type IdScan = {
  visibility: string;
  descending: boolean;
  total?: number;
};

export async function idWindow(
  tx: TransactionSQL,
  kind: string,
  scan: IdScan,
  visibility: string,
  count: number,
  offset: number,
  lastKey?: string,
) {
  const lower = kind + "/",
    upper = kind + "0";
  const boundary = scan.descending
    ? tx`r.key >= ${lower} and r.key < ${lastKey ?? upper}`
    : tx`r.key > ${lastKey ?? lower} and r.key < ${upper}`;
  const order = scan.descending ? tx`r.key desc` : tx`r.key asc`;
  // After any change, take the latest revision visible at page one. Test
  // for deletion *after* LIMIT so an older live version cannot resurface.
  const source =
    scan.visibility === visibility
      ? tx`select r.key, r.current_version as version from resource r
        where ${boundary} and not r.deleted`
      : tx`select r.key, head.version from resource r
        cross join lateral (
          select v.version, v.body is null as deleted from revision v
          where v.key=r.key and pg_visible_in_snapshot(v.written_by,${scan.visibility}::pg_snapshot)
          order by v.version desc limit 1
        ) head where ${boundary} and not head.deleted`;
  const rows = await tx<
    Hit[]
  >`${source} order by ${order} limit ${count + 1} offset ${lastKey ? 0 : offset}`;
  const more = rows.length > count;
  if (more) rows.pop();
  if (
    scan.total !== undefined &&
    (rows.length !== Math.min(count, Math.max(0, scan.total - offset)) ||
      more !== offset + count < scan.total)
  )
    throw new SearchError("Search expired", 410);
  return { rows, more };
}

export async function idTotal(tx: TransactionSQL, kind: string) {
  const [row] = await tx`select count(*)::text as n from resource
    where key >= ${kind + "/"} and key < ${kind + "0"} and not deleted`;
  if (Number(row.n) > 2147483647)
    throw new SearchError("Total exceeds FHIR integer range", 422);
  return Number(row.n);
}
