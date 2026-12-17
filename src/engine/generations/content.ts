import { collectionGeneration } from "./collections";
import type { TransactionSQL } from "bun";
import { generation, preContentGeneration } from "../metadata";
import { reprojectKinds } from "./project";

export async function installContent(tx: TransactionSQL) {
  await tx.unsafe(await Bun.file(import.meta.dir + "/../search/content.sql").text()).simple();
}

// Offline maintenance. Call only under the write gate and index state lock.
// Every pre-13 migration ends here. The generation 14 catalog also changes
// ordinals before @whole, so appending only the content suffix is unsafe.
// Generation 15 adds Community extensions to Task, Basic and Group, plus terminology URL terms.
export async function backfillContent(tx: TransactionSQL, slot: string) {
  if (generation !== collectionGeneration)
    throw Error("Unknown content transition. Use a full rebuild.");
  await installContent(tx);
  await reprojectKinds(tx, slot, [
    "Task", "Composition", "Communication", "DocumentReference", "Appointment",
    "Provenance", "Questionnaire", "QuestionnaireResponse", "Basic", "Device",
    "Library", "List", "MeasureReport", "Subscription", "Group", "ValueSet", "CodeSystem",
  ]);
  const [result] = await tx`select count(*) as added from indexed_term
    where slot=${slot} and code='@whole'`;
  return Number(result.added);
}

export async function upgradeContent(tx: TransactionSQL) {
  await tx`set local row_security=off`;
  await tx`lock table write_gate in share mode`;
  const [state] = await tx`select active,building from index_state for update`;
  if (state.building) throw Error("An index build is already running");
  const [current] = await tx`select definition from index_build where slot=${state.active} for update`;
  if (current.definition === generation) return 0;
  if (current.definition !== preContentGeneration)
    throw Error("Unknown content transition. Use a full rebuild.");
  const added = await backfillContent(tx, state.active);
  await tx`update index_build set definition=${generation} where slot=${state.active}`;
  await tx`update index_state set stamp=gen_random_uuid()`;
  return added;
}
