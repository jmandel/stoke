// Read-only. Run on an imported local clone with the normal reader grant.
// Record membership and version order as well as SQL cost on the same snapshot.
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { plan } from "../src/engine/query";
import { Engine, scopedRead } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
if (url.hostname !== "127.0.0.1" || !/^\/journey_[a-f0-9]{32}$/.test(url.pathname))
  throw Error("Use a local capacity clone");
const db = new SQL(url.href, { max: 1 });
const base = "http://localhost/fhir";
const access = { actor: "bench", epoch: "1", scopes: ["public"] };
try {
  const queries = await scopedRead(db, access, async (tx) => {
    await tx`set local statement_timeout = '30s'`;
    const senders: { value: string; n: number }[] = await tx`
      select value, count(*)::int as n from term
      where code='sender' and key like 'Communication/%' and value like 'Practitioner/%'
      group by value order by n desc,value collate "C"`;
    if (senders.length < 3) throw Error("Need an import with multiple comment authors");
    const frequent = senders[0],
      rare = senders.find((s) => s.n <= 3) ?? senders.at(-1)!;
    const group = "_has:Communication:part-of";
    const queries = new Map<string, string>();
    for (const [label, sender] of [
      ["rare", rare],
      ["frequent", frequent],
    ] as const) {
      queries.set(label + "-sender", group + ":sender=" + sender.value);
      queries.set(label + "-boolean", "_filter=" + group + ":sender re " + sender.value);
      queries.set(
        label + "-same",
        "_filter=" + group + "[sender re " + sender.value + ' and payload-text co "FHIR"]',
      );
      queries.set(label + "-nested", "_has:Task:part-of:" + group + ":sender=" + sender.value);
    }
    // An author with dozens of comments can drive a set of independent
    // reverse lookups. Tiny sets and very frequent authors miss this plan.
    const medium = senders.find(s => s.n <= 160 && s.n >= 40);
    if (medium) {
      for (const text of ["ballot", "backwards compatible"]) {
        queries.set("independent-" + text.replace(" ", "-"), new URLSearchParams({
          [group + ":sender"]: medium.value, [group + ":payload-text"]: text,
        }).toString());
      }
    }
    queries.set("word", group + ":payload-text=quorum");
    queries.set("broad", group + ":payload-text=FHIR");
    queries.set("chained", group + ":sender:Practitioner.name=Josh");
    queries.set("parent", "part-of.owner:Practitioner.name=Josh");
    queries.set("owner", "owner:Practitioner.name=Josh");
    queries.set("combined", "_filter=owner:Practitioner.name sw Josh or " + group + "[sender:Practitioner.name sw Josh]");
    queries.set("either-title", '_filter=summary co asynchronous or summary co "access control"');
    queries.set("common-title", '_filter=summary co "patient" or summary co "FHIR"');
    queries.set("mixed", "_filter=summary co asynchronous or " + group + ":sender re " + rare.value);
    queries.set(
      "broad-union",
      "_filter=summary co patient or " + group + ":sender re " + frequent.value,
    );
    queries.set(
      "scoped",
      "tracker=Basic/tracker-fhir&_filter=owner:Practitioner.name sw Josh or " + group + "[sender:Practitioner.name sw Josh]",
    );
    queries.set("nested-or", "_filter=" + group + "[sender:Practitioner.name sw Josh or sender:Practitioner.name sw Lloyd]");
    queries.set(
      "owner-and-commenter",
      "_filter=owner:Practitioner.name sw Josh and " + group + "[sender:Practitioner.name sw Josh]",
    );
    queries.set("branch", "owner:Practitioner.name=Josh|" + group + ":sender:Practitioner.name=Josh");
    queries.set("branch-nested", group + ":sender:Practitioner.name=Josh|" + group + ":sender:Practitioner.name=Lloyd");
    queries.set("ordinary-title", "summary:contains=asynchronous,access control");
    queries.set("ordinary-common", "summary:contains=patient,FHIR");
    queries.set("broad-summary-chain", "_filter=summary co FHIR or owner:Practitioner.name sw Josh");
    queries.set(
      "common-scoped",
      "tracker=Basic/tracker-fhir&_filter=summary co FHIR or owner:Practitioner.name sw Josh",
    );
    queries.set("common-not", "_filter=not (summary co FHIR or summary co patient)");
    queries.set("common-and", "_filter=summary co FHIR and owner:Practitioner.name sw Josh");
    queries.set(
      "common-cross",
      "_filter=(summary co FHIR or owner:Practitioner.name sw Josh) and priority eq routine",
    );
    queries.set(
      "common-and-title",
      "_filter=(summary co FHIR or summary co patient) and summary co asynchronous",
    );
    queries.set("broad-text", "_filter=summary co FHIR or " + group + ":sender re " + frequent.value);
    console.error("Sender frequencies", rare.n, frequent.n);
    return queries;
  });
  const samples = Number(process.argv[2] ?? 3);
  if (!Number.isSafeInteger(samples) || samples < 0) throw Error("Expected a sample count");
  if (process.argv.includes("--reader")) {
    // Include tracking the snapshot, sorting, hydration, FHIR serialization and JSON parsing.
    // A restricted grant disables sharing for both full scans and bounded windows.
    // An empty private allowlist leaves the public result set unchanged.
    const engine = new Engine(db, base);
    const seen = new Map<string, string>();
    for (let i = 0; i <= samples; i++) {
      const order = [...queries];
      if (i % 2) order.reverse();
      for (const [name, query] of order) {
        const branch = name.startsWith("branch");
        const params = new URLSearchParams(branch ? "" : query);
        if (branch) for (const part of query.split("|")) params.append("branch", "Task?" + part);
        params.set("_sort", "-modified,_id");
        params.set("_count", "25");
        const path = base + (branch ? "/Task/$or?" : "/Task?") + params;
        const start = performance.now();
        const response = await engine.handle(new Request(path), {
          ...access,
          only: [],
          actor: "bench-" + i + "-" + name,
        });
        if (!response.ok) throw Error(name + " returned HTTP " + response.status);
        const bundle: any = await response.json();
        const ms = performance.now() - start;
        if ((bundle.entry?.length ?? 0) !== Math.min(25, bundle.total)) throw Error(name + " incomplete page");
        const hash = createHash("sha256")
          .update(JSON.stringify([bundle.total, bundle.entry ?? []]))
          .digest("hex")
          .slice(0, 16);
        if (i && hash !== seen.get(name)) throw Error("First page changed for " + name);
        seen.set(name, hash);
        console.log(JSON.stringify({ name, i, hash, count: bundle.total, ms }));
      }
    }
  } else
    await scopedRead(db, access, async (tx, _grant, _stamp, _version, indexes) => {
      await tx`set local statement_timeout = '30s'`;
      const hashes = new Map<string, string>();
      for (let i = 0; i <= samples; i++) {
        const order = [...queries];
        if (i % 2) order.reverse();
        for (const [name, query] of order) {
          const branches = name.startsWith("branch")
            ? query.split("|").map((q) => new URLSearchParams(q))
            : undefined;
          const params = new URLSearchParams(branches ? "" : query);
          params.set("_sort", "-modified,_id");
          // Engine.searchPage passes both the configured FHIR base and the
          // optional indexes read from this same snapshot.
          const p = plan("Task", params, branches, true, { ...indexes, base });
          if (!i) {
            const rows = await tx.unsafe(p.sql, p.values);
            const hash = createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
            if (name.endsWith("-boolean") && hashes.get(name.replace("-boolean", "-sender")) !== hash)
              throw Error("Equivalent sender queries disagree");
            const equivalent = new Map([
              ["branch", "combined"],
              ["branch-nested", "nested-or"],
              ["ordinary-title", "either-title"],
              ["ordinary-common", "common-title"],
            ]).get(name);
            if (equivalent && hashes.get(equivalent) !== hash)
              throw Error("Equivalent queries disagree on ordered keys or versions for " + name);
            hashes.set(name, hash);
          }
          const [row] = await tx.unsafe(
            "explain (analyze,buffers,timing off,format json) " + p.sql,
            p.values,
          );
          const result = row["QUERY PLAN"][0],
            node = result.Plan;
          if (!i && process.env.PLANS)
            await Bun.write(process.env.PLANS + "/" + name + ".json", JSON.stringify(result));
          console.log(
            JSON.stringify({
              name,
              i,
              hash: hashes.get(name),
              count: node["Actual Rows"],
              ms: result["Execution Time"],
              planning: result["Planning Time"],
              blocks: node["Shared Hit Blocks"] + node["Shared Read Blocks"],
              temp: node["Temp Written Blocks"],
            }),
          );
        }
      }
    });
} finally {
  await db.close();
}
