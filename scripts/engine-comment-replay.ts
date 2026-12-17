// Run against an isolated, disposable database through engine-check.sh.
// Each arm starts from the same historical version, including involvement.
import assert from "node:assert/strict";
import { records, digest } from "./community-resources";
import { insertSource } from "./engine-community-recovery";
import { requireGeneration } from "../src/engine/generations";
import { withRuntimeRoles } from "../src/engine/roles/fixture";
import { checkStoredReferences } from "../src/engine/commit";
import { Engine, scopedRead } from "../src/engine/store";
import { ScopedService } from "../src/engine/service";
import { readers } from "./engine-comment-sample";
import { arrivalSchedule, commentBaseline, commentTarget } from "./engine-capacity-arrivals";
import { commentActions, checkCommentDeck, CommentHttpError, commentFixtureProblem } from "./engine-capacity-comments";
import { involvedOf } from "../src/model";

const base = "http://localhost/fhir";
const access = { actor: "anonymous", epoch: "public", scopes: ["public"] };

export async function replay(path: string, pin: string, sample: string, repeat: boolean) {
  assert.equal(digest(path), pin);
  const rows = [...records(path)];
  assert.equal(digest(path), pin);
  const rate = repeat ? 20 : 40;
  const schedule = arrivalSchedule(repeat ? 274461 : 923747, {
    rate, seconds: 30, contributions: true, threads: true, workspace: true, wave: false,
  });
  const phase = repeat ? "initial" : "restart";
  if (!repeat) { Array.from(schedule()); Array.from(schedule()); }
  const comments = Array.from(schedule()).filter(a => a.kind === "comment");
  const expected = repeat ? { j: 221, user: 233, key: "Task/jira-fhir-28018" }
    : { j: 788, user: 324, key: "Task/jira-fhir-28028" };
  assert.equal(comments.length, rate * 30 / 40);
  await withRuntimeRoles(async (owner, reader, writer) => {
    await owner.begin(async tx => {
      await requireGeneration(tx, true);
      await insertSource(tx, rows);
    });
    const { tasks, initial } = await scopedRead(reader, access, async tx => {
      const heads = await tx`select r.key,v.body,v.version from resource r join revision v on r.key=v.key
        and r.current_version=v.version where r.kind='Task' and r.key like 'Task/jira-fhir-%' and not r.deleted
        order by md5(r.key) limit 2000`;
      const tasks: string[] = heads.map((r: any) => r.key);
      assert.equal(tasks.length, 2000);
      const initial = commentBaseline(tasks, heads);
      assert.equal(initial.sampleHash, sample);
      const selected = new Set([...tasks, ...readers]);
      await checkCommentDeck([...selected], keys => checkStoredReferences(tx, keys, "public", base));
      // Inactive historical authors can remain valid references. Only the
      // selected participants need to be active, as in the mixed driver.
      for (const r of rows) if (selected.has(r.key) && r.version === r.current_version)
        assert(!commentFixtureProblem(JSON.parse(r.body)), "Unexpected fixture state");
      return { tasks, initial };
    });
    const focus = comments.find(c => c.j === expected.j)!;
    assert(focus && focus.user === expected.user && commentTarget(tasks, focus.i).ref === expected.key);
    const engine = new Engine(reader, base);
    const endpoints = [0, 1].map(() => {
      const service = new ScopedService(writer, base, crypto.randomUUID());
      return Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
        const actor = req.headers.get("x-replay-actor");
        if (!actor || !readers.includes(actor)) return new Response(null, { status: 403 });
        if (req.method === "GET") return engine.handle(req, { ...access, actor });
        return service.handle(req, actor);
      } });
    });
    try {
      const submit = commentActions();
      const byTask = new Map<string,Set<string>>();
      const start = performance.now();
      const result = await Promise.all(comments.map(async ({ i, j, user }) => {
        const { ref } = commentTarget(tasks,i);
        const actor = readers[user].slice("Practitioner/".length);
        const trace = initial.trace(i, actor);
        assert.equal(trace.involvedAtPreflight, false);
        if (!byTask.has(ref)) byTask.set(ref, new Set());
        byTask.get(ref)!.add(actor);
        async function api(key: string, payload?: unknown) {
          const listener = endpoints[(user + Number(!payload)) % endpoints.length];
          const headers = new Headers({"x-replay-actor": readers[user]});
          if (payload) {
            headers.set("content-type", "application/fhir+json");
            headers.set("idempotency-key", "replay-" + j);
          }
          const res = await fetch(new URL("/fhir/" + key, listener.url), { headers, signal: AbortSignal.timeout(10000),
            method: payload ? "POST" : "GET", body: payload ? JSON.stringify(payload) : undefined });
          const bytes = await res.bytes();
          if (res.status !== (payload ? 201 : 200)) throw new CommentHttpError(res.status, bytes);
          return JSON.parse(new TextDecoder().decode(bytes));
        }
        const written = await submit(ref,actor,"Capacity replay " + j, body => api("Communication",body), key => api(key));
        return { j, ...written };
      }));
      const elapsed = Math.round(performance.now() - start);
      const failures = result.filter(r => r.failures.length);
      const distinct = [...byTask.values()].reduce((n,v) => n + v.size,0);
      const [counts] = await owner`select (select count(*)::int from receipt) receipts,
        (select count(*)::int from resource where kind='Communication') comments,
        (select count(*)::int from resource where kind='Provenance') proofs`;
      console.log(JSON.stringify({ rate, phase, elapsed, requests: comments.length, distinct,
        overlapping: result.filter(r => r.overlap).length, focus: result.find(r => r.j === focus.j),
        failures, counts }));
      assert.equal(failures.length,0);
      assert.equal(counts.comments, comments.length);
      assert.equal(counts.receipts, comments.length);
      assert.equal(counts.proofs, comments.length + distinct);
      for (const [key,actors] of byTask) {
        const [current] = await owner`select v.version,v.body from resource r join revision v using(key)
          where r.key=${key} and v.version=r.current_version`;
        assert.equal(current.version, rows.find(r => r.key === key).current_version + actors.size);
        const involved = involvedOf(JSON.parse(current.body));
        for (const actor of actors) assert(involved.includes(actor));
      }
    } finally {
      for (const server of endpoints) await server.stop(true);
    }
  }, 8);
}

if (import.meta.main) {
  const [path, pin, sample] = process.argv.slice(2);
  for (const repeat of [true, false]) await replay(path, pin, sample, repeat);
}
