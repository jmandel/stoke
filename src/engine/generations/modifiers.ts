import { backfillContent } from "./content";
import type { TransactionSQL } from "bun";
import { reprojectRepetitions } from "./repetitions";
import { repeatKinds } from "../metadata/composite";
import { generation, preRepeatGeneration, preRefIdentifierGeneration } from "../metadata";
import { indexedValues } from "../search/text";
import { parseRevision } from "../wire";

// Only this reviewed extractor change preserves every earlier posting and
// ordinal. New definitions or conversion rules require a new proof or rebuild.
const from = "dcedf9c66e2c8325382323782f6b73760ec4a4cb59d00450afc039adcf07dc4d";
const to = "0e17cc7944d87f6b6f25cf3c9d79b50f2f9e63084484713c5e9e6bcaf2b0112f";

function isModifier({ code, value }: { code: string; value: string }) {
  return (
    code.startsWith("@text:") ||
    code.startsWith("@ref-id:") ||
    code.startsWith("@id-type:") ||
    (code === "@system" && value.startsWith("@ref-id:"))
  );
}

// Offline, with index_state locked. Legacy migrations can reproject selected
// heads first. In that case replace any already-created modifier suffixes.
export async function backfillModifiers(
  tx: TransactionSQL,
  slot: string,
  legacy = true,
) {
  if (preRepeatGeneration !== to || preRefIdentifierGeneration !== from)
    throw Error("Unknown modifier transition. Use a full rebuild.");
  if (legacy)
    await tx`delete from indexed_term where slot=${slot} and
      (code like '@text:%' or code like '@ref-id:%' or code like '@id-type:%'
       or (code='@system' and value like '@ref-id:%'))`;
  await tx`declare modifier_heads no scroll cursor for
    select h.key,v.scope,v.body from index_head h join revision v using(key,version)
    where h.slot=${slot} and v.body is not null`;
  let scanned = 0,
    added = 0;
  for (;;) {
    const rows = await tx`fetch forward 256 from modifier_heads`;
    if (!rows.length) break;
    scanned += rows.length;
    const pending = [];
    for (const { key, scope, body } of rows) {
      if (repeatKinds.some(kind => key.startsWith(kind + "/"))) continue;
      const values = indexedValues(parseRevision(body));
      let suffix = false;
      for (const [ordinal, term] of values.entries()) {
        if (term.code === "@whole") continue;
        if (!isModifier(term)) {
          if (suffix) throw Error("Modifiers must follow all legacy terms");
          continue;
        }
        suffix = true;
        pending.push({
          slot,
          key,
          scope,
          ordinal,
          code: term.code,
          system: term.system ?? null,
          value: term.value,
        });
      }
    }
    for (let start = 0; start < pending.length; start += 1000) {
      const page = pending.slice(start, start + 1000);
      const result = await tx`insert into indexed_term ${tx(page)}`;
      if (result.count !== page.length)
        throw Error("Incomplete modifier backfill");
      added += result.count;
    }
  }
  await tx`close modifier_heads`;
  await reprojectRepetitions(tx, slot, true);
  await backfillContent(tx, slot);
  return { scanned, added };
}

export async function upgradeModifiers(tx: TransactionSQL) {
  await tx`set local row_security=off`;
  await tx`lock table write_gate in share mode`;
  const [state] = await tx`select active,building from index_state for update`;
  if (state.building) throw Error("An index build is already running");
  const slot = state.active;
  const [current] =
    await tx`select definition from index_build where slot=${slot} for update`;
  if (current.definition === generation) return { scanned: 0, added: 0 };
  if (current.definition !== from)
    throw Error("Unknown modifier transition. Use a full rebuild.");
  const result = await backfillModifiers(tx, slot, false);
  await tx`update index_build set definition=${generation} where slot=${slot}`;
  await tx`update index_state set stamp=gen_random_uuid()`;
  return result;
}
