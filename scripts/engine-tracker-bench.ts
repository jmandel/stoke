// Local HTTP comparison only. Alternate order, consume the complete response,
// and bypass each server's response cache. The HAPI rehearsal is read-only.
import { SQL } from "bun";
import { Engine } from "../src/engine/store";

const url = new URL(process.env.ENGINE_TEST_DB!);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres")
  throw Error("Expected local benchmark database");
const db = new SQL(url.href);
const host = "http://127.0.0.1:18116/fhir";
const hapi = "http://127.0.0.1:8197/fhir";
// Keep the connection pool warm, but start each request with an empty hit cache.
const server = Bun.serve({
  hostname: "127.0.0.1", port: 18116,
  fetch: req => new Engine(db, host).handle(req, {actor:"bench", epoch:"1", scopes:["public"]}),
});
try {
  for (const size of [50, 500]) for (let i = 0; i < 3; i++) {
    for (const tracker of ["fhir", "hta", "cda", "ballot"]) {
      const path = "/Task?tracker=Basic/tracker-" + tracker +
        "&status:not=completed,cancelled&_sort=-modified,_id&_count=" + size + "&_offset=0&_total=accurate";
      let reference: string | undefined;
      for (const variant of (i % 2 ? ["window","native","hapi"] : ["hapi","native","window"])) {
        const base = variant === "hapi" ? hapi : host;
        const target = base + path + (variant === "window" ? "&_maxresults=" + size : "");
        const start = performance.now();
        const res = await fetch(target, {
          headers: {"cache-control":"no-cache", accept:"application/fhir+json"},
          redirect: "error",
        });
        const text = await res.text();
        const data = JSON.parse(text);
        const ms = Math.round(performance.now()-start);
        if (!res.ok || !data.total || data.entry?.length !== Math.min(size,data.total))
          throw Error("Unexpected tracker response from " + base);
        if (base === host) {
          const page = JSON.stringify([data.total, data.entry]);
          if (reference && reference !== page) throw Error("Window and cursor results differ for " + tracker);
          reference = page;
        }
        console.log(tracker, size, i, variant, ms,
          res.status, data.total, data.entry.length, text.length);
      }
    }
  }
} finally {
  server.stop(true);
  await db.close();
}
