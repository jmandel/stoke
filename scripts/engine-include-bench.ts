// Compare include plans through the native FHIR HTTP handler, without a
// network. Use a disposable local clone of the public workspace.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { SQL } from "bun";
import { capability } from "../src/engine/capability";
import { Engine } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(
  url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname)
);
const db = new SQL(url.href, { max: 1 });
let engine = new Engine(db, "http://localhost/fhir");
const grant = { actor: "bench", epoch: "1", scopes: ["public"] };

async function read(path: string) {
  const request = new Request(new URL(path, engine.base + "/"));
  const start = performance.now();
  const response = await engine.handle(request, grant);
  const body = await response.text();
  const ms = performance.now() - start;
  assert.equal(response.status, 200, "Expected successful search");
  const bundle = JSON.parse(body);
  const rows = bundle.entry ?? [];
  const next = bundle.link?.find((l: any) => l.relation === "next")?.url;
  const digest = createHash("sha256")
    .update(JSON.stringify(rows))
    .digest("hex");
  const matches = rows.filter((r: any) => r.search.mode === "match").length;
  assert.equal(matches, 20);
  return {
    ms,
    next,
    digest,
    total: bundle.total,
    includes: rows.length - matches,
  };
}

const samples = new Map<string, number[]>();
const expected = new Map<string, string>();
function record(
  name: string,
  row: Awaited<ReturnType<typeof read>>,
  i: number
) {
  const key = name.replace(/-typed|-plain/, "");
  if (i === 0)
    console.log(
      name,
      row.total ?? "-",
      row.includes,
      row.digest,
      row.ms.toFixed(1)
    );
  if (!expected.has(key)) expected.set(key, row.digest);
  assert.equal(
    expected.get(key),
    row.digest,
    "Result entries changed for " + name
  );
  if (!i) return;
  if (!samples.has(name)) samples.set(name, []);
  samples.get(name)!.push(row.ms);
}

try {
  if (process.argv.includes("--varied")) {
    // Verify wildcard expansion on different real pages against the named
    // parameters advertised in the reader's inventory. Compare full entries.
    for (const reverse of [false, true]) {
      const param = reverse ? "_revinclude" : "_include";
      const task = capability().rest[0].resource.find(r => r.type === "Task")!;
      const fields = reverse ? task.searchRevInclude : task.searchInclude;
      const named = fields!
        .filter((code) => !code.endsWith("*"))
        .map((code) => "&" + param + "=" + code)
        .join("");
      const times: number[] = [];
      let includes = 0;
      for (const offset of [
        0, 20, 80, 230, 460, 770, 1200, 1920, 3780, 4500, 7800, 11110, 22000,
        38200, 44040, 55200,
      ]) {
        const path =
          "Task?tracker=Basic/tracker-fhir&_sort=-modified&_count=20&_elements=id&_total=none&_maxresults=20&_offset=" +
          offset;
        const result = await read(path + "&" + param + "=*");
        times.push(result.ms);
        includes += result.includes;
        assert.equal(result.digest, (await read(path + named)).digest);
      }
      times.sort((a, b) => a - b);
      console.log(
        param,
        "pages",
        times.length,
        "includes",
        includes,
        "median",
        ((times[7] + times[8]) / 2).toFixed(1),
        "max",
        times.at(-1)!.toFixed(1)
      );
    }
    const over = await engine.handle(
      new Request(
        engine.base + "/Task?tracker=Basic/tracker-fhir&_revinclude=*&_count=20"
      ),
      grant
    );
    assert.equal(over.status, 422);
    assert.match(await over.text(), /lookup budget/);
    const wide = await read(
      "Communication?_sort=_id&_elements=id&_count=20&_include=Communication:part-of:Task"
    );
    assert(wide.total > 100000 && wide.next);
    console.log(
      "complete comments",
      wide.total,
      "first",
      wide.ms.toFixed(1),
      "next",
      (await read(wide.next)).ms.toFixed(1)
    );
  } else if (process.argv.includes("--wildcard")) {
    const path =
      "Task?tracker=Basic/tracker-fhir&_sort=-modified&_count=20&_elements=id&_total=none&_maxresults=20&";
    const queries = [
      "_include=*",
      "_revinclude=Communication:*",
      "_revinclude=*",
    ];
    for (let i = 0; i <= 12; i++) {
      for (let j = 0; j < queries.length; j++) {
        const q = queries[(i + j) % queries.length];
        record(q, await read(path + q), i);
      }
    }
  } else {
    for (const [name, path, target] of [
      [
        "issues",
        "Task?tracker=Basic/tracker-fhir&owner:missing=false&_include=Task:owner",
        "Practitioner",
      ],
      [
        "comments",
        "Communication?sent=ge2025&_include=Communication:part-of",
        "Task",
      ],
    ]) {
      for (let i = 0; i <= 8; i++) {
        for (const type of i % 2 ? ["typed", "plain"] : ["plain", "typed"]) {
          // Give each pair its own cursor store to measure one reader independently.
          engine = new Engine(db, engine.base);
          const query =
            path +
            (type === "plain" ? "" : ":" + target) +
            "&_elements=id&_sort=_id&_count=20";
          const first = await read(query);
          assert(first.next && first.total > 20);
          record(name + "-" + type + "-first", first, i);
          record(name + "-" + type + "-next", await read(first.next), i);
        }
      }
    }
  }
  for (const [key, ms] of samples) {
    ms.sort((a, b) => a - b);
    console.log(
      key,
      "median",
      ((ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2).toFixed(1),
      "max",
      ms.at(-1)!.toFixed(1)
    );
  }
} finally {
  await db.close();
}
