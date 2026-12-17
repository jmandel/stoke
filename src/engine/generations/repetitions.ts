import { backfillContent } from "./content";
import type { TransactionSQL } from "bun";
import { generation, preContentGeneration, preRepeatGeneration } from "../metadata";
import { repeatKinds, repetition } from "../metadata/composite";
import { reprojectKinds } from "./project";

// Only Group and DocumentReference changed. A legacy slot can point at an
// older revision. Reproject its own heads and verify every resulting term.
export async function reprojectRepetitions(tx: TransactionSQL, slot: string, legacy: boolean) {
  if (preContentGeneration !== "1261cd97bed7979246039779d8b823459602f53e5e090b57bb211f8acc38b814")
    throw Error("Unknown repetition transition. Use a full rebuild.");
  // Earlier upgrades also need modifiers on rows without repetitions.
  return reprojectKinds(tx, slot, repeatKinds, legacy
    ? tx`true`
    : tx`not exists (select from pg_temp.unchanged_repetitions n
        where n.key=h.key and n.version=h.version)`);
}

// Build a list of immutable revisions with no relevant child before
// blocking writers. New keys and changed revisions will miss that list.
// Use READ COMMITTED for the fresh view of heads after taking the gate.
export async function upgradeRepetitions(tx: TransactionSQL) {
  await tx`set local row_security=off`;
  const [start] = await tx`select active,stamp,building,definition,
    current_setting('transaction_isolation') as isolation
    from index_state join index_build on slot=active`;
  if (start.building) throw Error("An index build is already running");
  if (start.definition === generation) return { heads: 0, terms: 0 };
  if (start.definition !== preRepeatGeneration)
    throw Error("Unknown repetition transition. Use a full rebuild.");
  if (start.isolation !== "read committed") throw Error("Repetition upgrade requires READ COMMITTED");
  await tx`create temporary table unchanged_repetitions (
    key text collate "C" primary key, version integer not null) on commit drop`;
  for (const kind of repeatKinds) {
    const path = repetition(kind)!.path;
    await tx`insert into pg_temp.unchanged_repetitions
      select h.key,h.version from index_head h join revision v using(key,version)
      where h.slot=${start.active} and h.key>${kind + "/"} and h.key<${kind + "0"}
        and v.body::json -> ${path}::text is null`;
  }
  await tx`analyze pg_temp.unchanged_repetitions`;
  await tx`lock table write_gate in share mode`;
  const [state] = await tx`select active,stamp,building from index_state for update`;
  if (state.building || state.active !== start.active || state.stamp !== start.stamp)
    throw Error("Index state changed during repetition scan. Retry.");
  const slot = state.active;
  const [current] = await tx`select definition from index_build where slot=${slot} for update`;
  if (current.definition !== preRepeatGeneration)
    throw Error("Index definition changed during repetition scan");
  const result = await reprojectRepetitions(tx, slot, false);
  await backfillContent(tx, slot);
  await tx`update index_build set definition=${generation} where slot=${slot}`;
  await tx`update index_state set stamp=gen_random_uuid()`;
  return result;
}
