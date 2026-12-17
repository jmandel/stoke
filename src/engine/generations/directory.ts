import { backfillModifiers } from "./modifiers";
import type { TransactionSQL } from "bun";
import { generation, preRefIdentifierGeneration } from "../metadata";
import { refreshTermDates } from "./index";
import { projectPage } from "./project";

// Reviewed source and destination only. A metadata addition changes the
// source hash for *every* historical extractor constant computed at runtime.
// Never infer an old installation's identity from the new definitions.
const from = "664cd71a7219b55871b8d4b0b9dc267da4d658072756f5d22861869fb2b0e1b9";
const to = "dcedf9c66e2c8325382323782f6b73760ec4a4cb59d00450afc039adcf07dc4d";

// The original catalog contains no Period or Timing date parameters. The
// only changes to existing postings in this transition are these two types.
// Caller owns the transaction. Use a fresh build for larger directories
// where holding the writer guard during projection would be disruptive.
export async function upgradeDirectory(tx: TransactionSQL) {
  await tx`set local row_security=off`;
  await tx`lock table write_gate in share mode`;
  const [state] = await tx`select active,building from index_state for update`;
  if (state.building) throw Error("An index build is already running");
  const slot = state.active;
  const [current] =
    await tx`select definition from index_build where slot=${slot} for update`;
  if (current.definition === generation)
    return { upgraded: false, heads: 0, terms: 0 };
  if (current.definition !== from || preRefIdentifierGeneration !== to)
    throw Error("Unknown directory transition. Use a full rebuild.");
  const [dates] =
    await tx`select exists(select from pg_trigger where tgrelid='indexed_term'::regclass
    and tgname='index_dates' and tgenabled in ('O','A')) as installed`;
  if (!dates.installed)
    throw Error(
      "Missing date trigger. Install the temporal schema before upgrading.",
    );
  await refreshTermDates(tx);
  let heads = 0,
    terms = 0;
  for (const kind of ["Organization", "PractitionerRole"]) {
    let after = kind + "/";
    for (;;) {
      const batch =
        await tx`select r.key,r.scope,r.current_version as version,r.deleted,v.body,
           v.version as stored,null::integer as projected
        from resource r left join revision v on v.key=r.key and v.version=r.current_version
        where r.key>${after} and r.key<${kind + "0"}
        order by r.key limit 128`;
      if (!batch.length) break;
      if (batch.some((row: { stored: number | null }) => row.stored === null))
        throw Error("Missing directory revision");
      // Force a fresh extraction even for heads whose revision is unchanged.
      terms += await projectPage(tx, slot, batch, "fill");
      heads += batch.length;
      after = batch.at(-1)!.key;
    }
  }
  await backfillModifiers(tx,slot);
  await tx`update index_build set definition=${generation} where slot=${slot}`;
  await tx`update index_state set stamp=gen_random_uuid()`;
  return { upgraded: true, heads, terms };
}
