import { expect, test } from "bun:test";
import { SQL } from "bun";
import { statementFamily } from "../../../scripts/engine-capacity-io";

test.skipIf(!process.env.ENGINE_TEST_DB)("capacity labels separate setup and access checks from text retrieval", async () => {
  const db = new SQL(process.env.ENGINE_TEST_DB!);
  try {
    const cases = [
      ["select set_config('role','engine_reader',true)", "sessionSetup"],
      ["select\n      set_config('role','engine_reader',true), to_regprocedure('public.text_hits(text,text,boolean,text)')", "sessionSetup"],
      ["with groups as materialized (select 1) select * from groups", "authority"],
      ["with member_keys as materialized (select 1), groups as materialized (select 1) select * from public.read_policy_candidates($1)", "authority"],
      ["select hit_key from public.text_hits($1,$2,$3,$4)", "textMatch"],
      ["select hit_key from public.title_hits($1,$2,$3,$4,$5)", "titleMatch"],
    ];
    for (const [statement, family] of cases) {
      const [row] = await db`select ${statementFamily(db)} as family from (select ${statement}::text as q) s`;
      expect(row.family).toBe(family);
    }
  } finally {
    await db.close();
  }
});
