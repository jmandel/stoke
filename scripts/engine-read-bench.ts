// Read-only local fixture. An all-public dataset lets us compare the same
// query as the owner and as the normal RLS reader without changing policy.
import { SQL } from "bun";
import { plan } from "../src/engine/query";
import { scopedRead } from "../src/engine/store";
import { CS_WIKI } from "../src/wiki/model";
const url = new URL(process.env.ENGINE_TEST_DB!);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres")
  throw Error("Expected local benchmark database");
const db = new SQL(url.href, { max: 1 });
const access = { actor: "bench", epoch: "1", scopes: ["public"] };
const subject = "subject=Group/cf-fmg";
const windowed = "&_sort=-modified,_id&_count=25&_maxresults=25&_total=accurate";
const queries = [
  ["open excluding ballots", "Task", "tracker:not=Basic/tracker-ballot&status:not=completed,cancelled" + windowed],
  ["without tracker", "Task", "tracker:missing=true" + windowed],
  ["owner prefix", "Task", "owner:Practitioner.name=Josh" + windowed],
  ["owner filter", "Task", "_filter=owner:Practitioner.name sw Josh" + windowed],
  ["commenter prefix", "Task", "_has:Communication:part-of:sender:Practitioner.name=Josh" + windowed],
  ["parent owner", "Task", "part-of.owner:Practitioner.name=Josh" + windowed],
  ["rare substring", "Task", "_filter=summary co asynchronous" + windowed],
  ["common substring", "Task", "_filter=summary co patient" + windowed],
  ["combined substring", "Task", "_filter=summary co minute or summary co network" + windowed],
  ["issue provenance", "Provenance", "target=Task/jira-fhir-45425"],
  ["missing provenance", "Provenance", "target=Task/missing"],
  ["preview", "Task", "_sort=-modified,_id&_count=8&_maxresults=8&_total=none"],
  ["recent", "Task", "_sort=-modified,_id&_count=8&_offset=0&_total=accurate"],
  ["space", "Composition", subject],
  [
    "outline",
    "Composition",
    subject +
      "&type=" +
      CS_WIKI +
      "|wiki-page," +
      CS_WIKI +
      "|wiki-template&status=final,amended&_lastUpdated=le2026-12-16T00:00:00Z",
  ],
  ["templates", "Appointment", "status=proposed"],
  [
    "dates",
    "Appointment",
    "status=booked,cancelled&date=ge2026-12-13T00:00:00.000Z&date=lt2026-12-28T00:00:00.000Z",
  ],
  [
    "workbench",
    "Task",
    "tracker=Basic/tracker-fhir&status:not=completed,cancelled&_sort=-modified,_id",
  ],
] as const;
const median = (values: number[]) =>
  values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
  if ((await db`select from resource where scope<>'public' limit 1`).length)
    throw Error("Only use a public fixture");
  for (const [name, kind, query] of queries) {
    const p = plan(kind, new URLSearchParams(query));
    const samples = [[], []] as { time: number; blocks: number }[][];
    let count: number | undefined;
    for (let i = 0; i < 6; i++)
      for (const role of i % 2 ? [0, 1] : [1, 0]) {
        const measure = async (tx: import("bun").TransactionSQL) => {
          const [row] = await tx.unsafe(
            "explain (analyze,buffers,timing off,format json) " + (p.leading ?? p.sql),
            p.values
          );
          const result = row["QUERY PLAN"][0],
            node = result.Plan;
          count ??= node["Actual Rows"];
          if (count !== node["Actual Rows"])
            throw Error("Visible count changed");
          if (i)
            samples[role].push({
              time: result["Execution Time"],
              blocks: node["Shared Hit Blocks"] + node["Shared Read Blocks"],
            });
        };
        if (role) await scopedRead(db, access, measure);
        else
          await db.begin(
            "isolation level repeatable read read only",
            async (tx) => {
              // Security-definer key lookups always require an explicit
              // grant. Only table RLS differs between these two runs.
              await tx`select set_config('engine.access',${JSON.stringify(access)},true)`;
              await tx`set local jit=off`;
              await tx`set local time zone 'UTC'`;
              await measure(tx);
            }
          );
      }
    const [owner, reader] = samples.map((s) => ({
      ms: median(s.map((x) => x.time)),
      buffers: median(s.map((x) => x.blocks)),
    }));
    console.log(JSON.stringify({ name, count, owner, reader }));
  }
} finally {
  await db.close();
}
