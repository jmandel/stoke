import type { TransactionSQL } from "bun";
import { indexedValues } from "../search/text";
import { parseResource, validateResource } from "../wire";

type Revision = { key: string; version: number; body: string | null };
export function checkBody(row: Revision) {
  if (row.body === null) return null;
  const r = parseResource(row.body);
  if (r.resourceType + "/" + r.id !== row.key || r.meta?.versionId !== String(row.version))
    throw Error("Revision identity mismatch");
  validateResource(r);
  return r;
}

type Head = Revision & { scope: string; deleted: boolean; projected: number | null };
function expected(row: Head) {
  if (row.deleted !== (row.body === null)) throw Error("Inconsistent revision head or tombstone");
  const r = checkBody(row);
  return r
    ? indexedValues(r).map(({ code, value, system, occurrence }, ordinal) => ({
        key: row.key,
        scope: row.scope,
        ordinal,
        code,
        value,
        system: system ?? null,
        occurrence: occurrence ?? null,
      }))
    : [];
}

// Rows are sorted by key in the database's C collation. Re-extract from
// the revision during verification, independently of the buffered writes.
export async function projectPage(
  tx: TransactionSQL,
  slot: string,
  rows: Head[],
  mode: "stage" | "fill" | "restore" | "verify"
) {
  const keys = rows.map((r) => r.key);
  if (mode !== "verify") {
    const pending = mode === "restore" ? rows : rows.filter((r) => r.projected !== r.version);
    if (pending.length) {
      if (mode === "fill" || mode === "stage") {
        await tx`delete from index_head where slot=${slot} and key in ${tx(pending.map((r) => r.key))}`;
        await tx`insert into index_head ${tx(pending.map(({ key, version }) => ({ slot, key, version })))}`;
      }
      const terms = pending.flatMap(expected).map((t) => ({ ...t, slot }));
      for (let i = 0; i < terms.length; i += 1000)
        await tx`insert into indexed_term ${tx(terms.slice(i, i + 1000))}`;
    }
  }
  // Restore does a separate, complete verification after loading the last page.
  // Its cursor is contiguous in C collation. Use bounded ranges on both
  // compound indexes, even when the new tables have no planner statistics.
  if (mode === "stage" || mode === "restore") return 0;
  const start = keys[0],
    end = keys.at(-1)!;
  const heads =
    mode === "verify"
      ? await tx`select key,version from index_head where slot=${slot}
       and key between ${start} and ${end} order by key`
      : await tx`select key,version from index_head where slot=${slot}
       and key in ${tx(keys)} order by key`;
  const found =
    mode === "verify"
      ? await tx`select key,scope,ordinal,code,value,system,occurrence from indexed_term where slot=${slot}
       and key between ${start} and ${end} order by key,ordinal`
      : await tx`select key,scope,ordinal,code,value,system,occurrence from indexed_term where slot=${slot}
       and key in ${tx(keys)} order by key,ordinal`;
  const values = rows.flatMap(expected);
  if (
    heads.length !== rows.length ||
    rows.some((r, i) => heads[i].key !== r.key || heads[i].version !== r.version) ||
    found.length !== values.length ||
    values.some((r, i) => {
      const t = found[i];
      return (
        r.key !== t.key ||
        r.scope !== t.scope ||
        r.ordinal !== t.ordinal ||
        r.occurrence !== t.occurrence ||
        r.code !== t.code ||
        r.value !== t.value ||
        r.system !== t.system
      );
    })
  )
    throw Error("Search index differs from current revisions");
  return values.length;
}

// Offline migrations can operate on an older slot. Always use the revision
// named by that slot's head, including tombstones, and verify every term.
export async function reprojectKinds(
  tx: TransactionSQL,
  slot: string,
  kinds: readonly string[],
  include = tx`true`
) {
  let heads = 0,
    terms = 0;
  for (const kind of kinds) {
    let after = kind + "/";
    for (;;) {
      const rows = await tx`with pending as materialized (
          select h.key,h.version from index_head h
          where h.slot=${slot} and h.key>${after} and h.key<${kind + "0"} and ${include}
          order by h.key limit 128
        ) select h.key,h.version,v.scope,v.body,v.version as stored,
          v.body is null as deleted,null::integer as projected
        from pending h left join revision v using(key,version) order by h.key`;
      if (!rows.length) break;
      if (rows.some((v: { stored: number | null }) => v.stored == null))
        throw Error("Missing index revision");
      terms += await projectPage(tx, slot, rows, "fill");
      heads += rows.length;
      after = rows.at(-1)!.key;
    }
  }
  return { heads, terms };
}
