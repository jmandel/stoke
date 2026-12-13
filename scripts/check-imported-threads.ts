// Compare the permitted export with persisted Communications. Print counts only.
import { readdirSync } from "node:fs";
import { strict as assert } from "node:assert";
import { demoBase } from "./demo-target";
import { commToComment } from "../src/model";
import { threads, replyTo, quoteOf } from "../src/wiki/threads";

const dir = process.argv[2];
const report = await Bun.file(process.argv[3]).json();
assert.equal(report.base, demoBase);
assert(!report.dryRun);
const pages = new Set(report.perPage.map((p: any) => String(p.id)));
const expected: any[] = [];
for (const file of readdirSync(dir + "/comments")) {
  const id = file.replace(/\.json$/, "");
  if (!pages.has(id)) continue;
  for (const c of await Bun.file(dir + "/comments/" + file).json()) expected.push({ c, id });
}
assert.equal(expected.length, report.comments);
const loaded = new Map<string, any>();
for (let i = 0; i < expected.length; i += 50) {
  const batch = expected.slice(i, i + 50);
  const res = await fetch(demoBase + "/Communication?_count=50&_id=" + batch.map(({ c }) => "cf-c-" + c.id).join(","), {
    redirect: "error",
  });
  assert(res.ok);
  for (const { resource: r } of (await res.json()).entry ?? []) loaded.set(r.id, r);
}
assert.equal(loaded.size, expected.length);
const roots = threads([...loaded.values()].map(commToComment));
const byId = new Map(roots.map((g) => [g.root.id, g]));
for (const { c, id } of expected) {
  const key = "cf-c-" + c.id;
  const actual = loaded.get(key);
  assert(actual?.partOf?.[0]?.reference === "Composition/cf-" + id, key);
  const parent = c.ancestors.find((a: any) => a.type === "comment");
  assert(replyTo(actual) === (parent ? "cf-c-" + parent.id : undefined), key);
  assert(quoteOf(actual)?.exact === c.extensions.inlineProperties?.originalSelection, key);
  if (!parent) {
    assert(byId.get(key)?.resolved === (c.extensions.resolution === "resolved"), key);
    assert(!!byId.get(key)?.detached === (c.extensions.resolution === "dangling"), key);
  }
}
console.log({
  pages: new Set(expected.map((x) => x.id)).size,
  comments: loaded.size,
  roots: roots.length,
  replies: roots.reduce((n, g) => n + g.replies.length, 0),
  quotes: roots.filter((g) => g.quote).length,
  resolved: roots.filter((g) => g.resolved).length,
  detached: roots.filter((g) => g.detached).length,
});
