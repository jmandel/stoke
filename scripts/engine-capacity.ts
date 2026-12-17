import { checkCommentDeck, commentActions, commentFixtureProblem, CommentHttpError } from "./engine-capacity-comments";
import { approvedCapacityPolicies, checkCapacityPolicies, checkPreviewHomes, trackerSubmission, unitFilter } from "./engine-capacity-community";
import { intakePolicy } from "../src/community/intake";
import { issueDetail } from "./engine-capacity-detail";
// Only run against a disposable journey clone of the public imported corpus.
// The application is a child process. No user-supplied HTTP target or cookies.
import { ioDifference, ioSample } from "./engine-capacity-io";
import { arrivalSchedule, arrivalPlan, commentTarget, commentBaseline } from "./engine-capacity-arrivals";
import { groupReads } from "./engine-capacity-batch";
import { SQL } from "bun";
import { issueSubmission } from "./engine-contention-check";
import { seed, scopedRead } from "../src/engine/store";
import { checkStoredReferences, transaction } from "../src/engine/commit";
import { authorityScope, policyResource, membershipGroup } from "../src/engine/access";
import { pageComposition } from "../src/wiki/model";
import { listingPath } from "../client/issues/listing";
import { applyDirectoryHeaders, nativeIssueFilter } from "../client/api";
import { workspaceCatalog } from "../client/workspaceCatalog";
import { expandSearch } from "./engine-capacity-expand";
import { previewTrace } from "./engine-capacity-preview";
import { parseScope } from "../client/search/scope";
import { discover, globalSearch } from "../client/discovery";
import { groupToSpace, joinTrackers, practitionerToUser } from "../src/model";
import assert from "node:assert/strict";

// Keep longer, independent full-text work out of the title response.
function actionReads(single: (path: string) => Promise<any>, post: (bundle: unknown) => Promise<any>) {
  const grouped = groupReads(single, post);
  if (!process.argv.includes("--parallel-text")) return grouped;
  return (path: string) =>
    /[?&](?:_content|payload-text|_text|issue-discovery)=/.test(path) ? single(path) : grouped(path);
}

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(["postgres:", "postgresql:"].includes(url.protocol) && !url.search && !url.hash &&
  url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const {rate, seconds, wave} = arrivalPlan(process.argv.slice(2));
const converted = process.argv.includes("--community-preview");
if (converted) assert(!process.argv.includes("--publication"), "Use the scoped mixed worker on converted data");
const policyFile = process.env.STOKE_CAPACITY_POLICIES;
if (policyFile !== undefined) assert(converted && policyFile, "Reviewed policies require --community-preview");
const approved = policyFile ? approvedCapacityPolicies(policyFile) : undefined;
const sampledWrites = process.argv.includes("--sampled-writes");
const traceComments = process.argv.includes("--trace-comments");
if (sampledWrites) assert(process.argv.includes("--contributions"), "--sampled-writes requires --contributions");
const restartOne = process.argv.includes("--restart-one");
if (restartOne)
  assert(process.argv.includes("--restart") && process.argv.includes("--two-workers"),
    "--restart-one requires --two-workers and --restart");
const db = new SQL(url.href, { max: 4 });
const actor = (i: number) => "load-reader-" + i;
const person = (i: number) => "Practitioner/" + actor(i);
const group = (id: string, n: number, index: (i: number) => number) => ({
  resourceType: "Group",
  id,
  type: "practitioner",
  actual: true,
  active: true,
  member: Array.from({ length: n }, (_, i) => ({ entity: { reference: person(index(i)) } })),
});
async function fixture() {
  assert((await db`select to_regclass('revision_references') as idx`)[0].idx);
  if (approved) {
    // Exercise the same authority set as the preview. Clone the provisioned
    // template afresh for each driver invocation, before synthetic readers.
    assert(!(await db`select from resource where key='Basic/load-policy-0' limit 1`).length,
      "Use a fresh capacity clone of the provisioned preview");
    const rows = await db`select r.key,r.scope,v.body from resource r join revision v
      on r.key=v.key and r.current_version=v.version where r.scope=${authorityScope}`;
    console.error(JSON.stringify({simulation: checkCapacityPolicies(rows, approved)}));
  }
  if ((await db`select from resource where key='Basic/load-policy-0'`).length) {
    assert(!(await db`select from resource where key='Basic/preview-file-fhir' limit 1`).length,
      "The provisioned preview needs its reviewed bundle and a fresh capacity clone");
    const marked = await db`select from resource where key='Basic/load-filing' and scope=${authorityScope} and not deleted`;
    assert(!!marked.length === converted, "Use the fixture mode that initialized this clone");
    return;
  }
  if (converted) {
    assert(!(await db`select from resource where scope<>'public' and
      not (${!!approved} and scope=${authorityScope}) and
      (deleted or scope not like 'home-%' or kind not in ('Group','Organization')) limit 1`).length,
      "Use a fresh stage clone before provisioning");
    const homes = await db`select r.key,r.scope,v.body from resource r join revision v
      on r.key=v.key and r.current_version=v.version where r.scope like 'home-%'`;
    console.error(JSON.stringify({preview: checkPreviewHomes(homes)}));
  } else assert(!(await db`select from resource where scope<>'public' limit 1`).length);
  const items: { scope: string; resource: any }[] = Array.from({ length: 400 }, (_, i) => ({
    scope: "public",
    resource: {
      resourceType: "Practitioner",
      id: actor(i),
      active: true,
      name: [{ text: "Load Reader " + i }],
    },
  }));
  for (let i = 0; i <= 40; i++) {
    const scope = "load-" + i;
    items.push(
      { scope, resource: { resourceType: "Basic", id: scope, code: { text: "Reader check" } } },
      {
        scope: authorityScope,
        resource: policyResource({
          scope,
          id: "load-policy-" + i,
          root: "Basic/" + scope,
          managers: [person(9001)],
          readers: i === 40 ? [{ kind: "member" }] : [{ kind: "group", reference: "Group/" + scope }],
        }),
      },
      {
        scope: authorityScope,
        resource:
          i === 40
            ? group(membershipGroup.split("/")[1], 4000, (j) => j * 2)
            : group(scope, 10, (j) => i + j * 40),
      }
    );
  }
  if (converted && !approved) items.push({scope: authorityScope, resource: intakePolicy(
    "Basic/tracker-fhir", Array.from({ length: 400 }, (_, i) => person(i)), "load-filing")});
  await seed(db, items);
}
const publication = process.argv.includes("--publication");
const grant = { actor: "anonymous", epoch: "public", scopes: ["public"] };
const origin = "http://127.0.0.1:18179";
const children: ReturnType<typeof Bun.spawn>[] = [];
async function stopWorkers() {
  for (const child of children) {
    child.kill();
    await child.exited;
  }
  children.length = 0;
}
try {
  await fixture();
  const churn = process.argv.includes("--churn");
  const rotation = "load-rotate";
  if (churn && !(await db`select from resource where key='Group/load-rotate'`).length) {
    await seed(db, [
      {
        scope: rotation,
        resource: { resourceType: "Basic", id: rotation, code: { text: "Rotating eligibility" } },
      },
      {
        scope: authorityScope,
        resource: policyResource({
          scope: rotation,
          id: "load-rotate-policy",
          root: "Basic/" + rotation,
          managers: [person(9001)],
          readers: [{ kind: "group", reference: "Group/" + rotation }],
        }),
      },
      { scope: authorityScope, resource: group(rotation, 1, () => 0) },
    ]);
  }
  const { fields, units, tasks, pages, spaces, trackers, users } = await scopedRead(db, grant, async (tx) => {
    // Check the actual recent-order window, not just the title sample.
    // Older runs may have pushed every imported issue beyond the prefix.
    const [recentTasks] = await tx`select count(*)::int as size,
      count(*) filter(where key like 'Task/jira-%')::int as imported,
      count(*) filter(where summary like 'concurrent issue %')::int as uniform
      from (select key,summary from task_listing order by modified desc nulls last,key limit 128) recent`;
    console.error(JSON.stringify({recentTasks, sampledWrites}));
    if (process.argv.includes("--imported-head"))
      assert(recentTasks.size === 128 && recentTasks.imported === 128, "Use a fresh import for recent Task comparisons");
    const fields =
      await tx`select 'https://stoke.exe.xyz/fhir/field/'||field as system,value,count(*) as n from (
      select 'workgroup' as field,unnest(workgroups) as value from task_listing
      union all select 'specification',unnest(specifications) from task_listing
    ) f where value ~ '^[a-z0-9.-]+$' group by field,value order by n desc,value,field`;
    const units = converted ? await tx`select value,count(*) as n from term
      where code='responsible-unit' and key like 'Task/%' group by value order by n desc,value` : [];
    if (converted) {
      assert(units.length, "Missing converted Task responsibility terms");
      console.error(JSON.stringify({ unitFilters: units.length }));
    }
    const keys = async (kind: string) =>
      (
        await tx`select key from resource where kind=${kind} and not deleted
      and (key like 'Task/jira-fhir-%' or key like 'Composition/cf-%') order by md5(key) limit 2000`
      ).map((r: { key: string }) => r.key);
    const catalog = async (kind: string) =>
      (
        await tx`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
      where r.kind=${kind} and not r.deleted`
      ).map((r: { body: string }) => JSON.parse(r.body));
    return {
      fields: converted ? fields.filter((f: any) => f.system.endsWith("/specification")) : fields,
      units,
      tasks: await keys("Task"),
      pages: await keys("Composition"),
      spaces: (await catalog("Group"))
        .map(groupToSpace)
        .filter((s: ReturnType<typeof groupToSpace>) => s.key),
      users: new Map<string, ReturnType<typeof practitionerToUser>>((await catalog("Practitioner")).map(practitionerToUser).map((u:ReturnType<typeof practitionerToUser>)=>[u.id,u])),
      trackers: joinTrackers(await catalog("Basic")).trackers,
    };
  });
  assert(fields.length > 50 && tasks.length && pages.length);
  const workers = [origin];
  if (process.argv.includes("--two-workers"))
    workers.push("http://127.0.0.1:18180");
  const restart = process.argv.includes("--restart");
  const sessionSecret = crypto.randomUUID();
  async function startWorker(endpoint: string) {
    const startup = performance.now();
    const port = Number(new URL(endpoint).port);
    const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    probe.stop(true);
    const child = Bun.spawn(["bun", "--no-env-file", "scripts/engine-demo.ts"], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        STOKE_DEMO: "1",
        STOKE_DEMO_BIND: "127.0.0.1",
        PORT: String(port),
        PUBLIC_URL: endpoint,
        STOKE_ENGINE_REHEARSAL: url.href,
        ...(publication || converted ? { STOKE_PUBLIC_PROJECTIONS: "1", STOKE_KEEP_DRAFT_HISTORY: "1" } : {}),
        ...(publication ? {} : { STOKE_ENGINE_MIXED: "1" }),
        ...(converted ? { STOKE_ENGINE_TRACKER_INTAKE: "1" } : {}),
        STOKE_ENGINE_SEARCH_TIMING: process.argv.includes("--timing") ? "1" : "0",
        STOKE_ENGINE_SEARCH_LIMIT: process.env.STOKE_ENGINE_SEARCH_LIMIT,
        STOKE_ENGINE_POOL_SIZE: process.env.STOKE_ENGINE_POOL_SIZE,
        SESSION_SECRET: sessionSecret,
        STOKE_BINARY_SWEEP: "off",
        NODE_ENV: "production",
      },
      stdout: "ignore",
      stderr: "inherit",
    });
    children.push(child);
    let started = false;
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw Error("Server failed");
      if (
        await fetch(endpoint + "/fhir/metadata")
          .then(async (r) => {
            await r.body?.cancel();
            return r.ok;
          })
          .catch(() => false)
      ) {
        started = true;
        break;
      }
      await Bun.sleep(100);
    }
    assert(started, "Application did not start");
    if (converted) {
      // The simulated client uses fetch directly, bypassing client/api.send.
      // Read capabilities before compiling any home-scoped search.
      const directory = await fetch(endpoint + "/fhir/Practitioner/$directory", {
        headers: { "x-stoke-acting-as": actor(0) }, redirect: "error", signal: AbortSignal.timeout(10000),
      });
      await directory.body?.cancel();
      assert(directory.ok, "Cannot read preview capabilities");
      applyDirectoryHeaders(directory.headers);
      assert(nativeIssueFilter, "Preview server does not advertise native issue filters");
    }
    if (restart) console.error(JSON.stringify({port, metadataMs: Math.round(performance.now()-startup)}));
  }
  for (const worker of workers) await startWorker(worker);
  if (publication) {
    const { publicationCheck } = await import("./engine-publication-check");
    await publicationCheck(origin);
  } else if (process.argv.includes("--outlines")) {
    const { outlineCheck } = await import("./engine-outline-check");
    await outlineCheck(origin, actor, process.argv.includes("--unconditional"));
  } else if (process.argv.includes("--comment-projection")) {
    const { commentProjection } = await import("./engine-discovery/comment-projection");
    await commentProjection(origin, actor(0));
  } else if (process.argv.includes("--identity-check")) {
    const { identityCheck } = await import("./engine-identity-check");
    await identityCheck(db, workers);
  } else if (process.argv.includes("--calendar-check")) {
    const { calendarCheck } = await import("./engine-calendar-check");
    await calendarCheck(db, workers, sessionSecret);
  } else if (process.argv.includes("--contention")) {
    const { contentionCheck } = await import("./engine-contention-check");
    await contentionCheck(workers);
  } else await runLoad();
  async function runLoad() {
  const sorts = [
    "-modified",
    "priority-order",
    "status-order",
    "summary",
    "-authored-on",
    "due",
    "identifier",
  ];
  const standardQueries = [
    "minutes",
    "FHIR Infrastructure minutes",
    "SMART",
    "asynchronous",
    "ballot reconciliation",
    "Patient access",
    "FHIR-60100",
    "US Core",
    "DocumentReference",
    "publication requests",
  ];
  // Keep common navigation queries, but vary most discovery actions with
  // imported title fragments and pasted titles. Exclude synthetic writes
  // and never put title text into measurement files.
  const queries = process.argv.includes("--varied") ? await scopedRead(db, grant, async tx => {
    const pool: string[] = [];
    for (const [code, pattern] of [["summary","Task/jira-fhir-%"],["title","Composition/cf-%"]]) {
      const sample = await tx`select value from term where code=${code} and key like ${pattern}
        and length(value) between 12 and 140 order by md5(key) limit 512`;
      assert(sample.length >= 200, "Need imported issue and page titles");
      for (const [i, {value}] of sample.entries()) {
        const words = value.match(/[\p{L}\p{N}]+/gu) as string[] | null;
        if (!words || words.length < 3) continue;
        pool.push(i % 3 === 0 ? value : words.slice(0, i % 3 === 1 ? 2 : 5).join(" "));
      }
    }
    const distinct = [...new Set(pool)];
    assert(distinct.length >= 200);
    return distinct.flatMap((q,i) => i % 3 ? [q] : [q, standardQueries[(i / 3) % standardQueries.length]]);
  }) : standardQueries;
  if (process.argv.includes("--preview-check")) {
    // Use actual authors, including queries with more matching titles than
    // fit in a preview. Restrict the source sample to the public read grant.
    // Compare digests across builds on an idle clone without logging any IDs.
    const authors = await scopedRead(db, grant, async tx => tx`
      select v.body::jsonb->>'title' as title,
        v.body::jsonb#>>'{author,0,reference}' as author
      from (select key,current_version from resource where key like 'Composition/cf-%'
        and not deleted order by md5(key) limit 400) r
      join revision v on r.key=v.key and r.current_version=v.version`);
    const cases: {q:string; me:string}[] = [];
    for (const {title, author} of authors) {
      const me = author?.match(/^Practitioner\/(.+)$/)?.[1];
      const words = title?.match(/[\p{L}\p{N}]+/gu);
      if (!me || !users.has(me) || !words || words.length < 3 || title.length > 140) continue;
      cases.push({me, q:title}, {me, q:words.find((w:string) => /^\p{L}{4,}$/u.test(w)) || words.slice(0,2).join(" ")});
      if (cases.length >= 100) break;
    }
    assert(cases.length === 100, "Need authored pages in the import");
    let requests = 0, probes = 0, mine = 0, overflow = 0;
    const digest = new Bun.CryptoHasher("sha256");
    const compare = process.argv.includes("--read-batch");
    const times = [[], []] as { first?: number; complete: number; requests: number }[][];
    for (const [i,{me,q}] of cases.entries()) {
      // The sampled author controls ranking and the author filter only.
      // Load-reader credentials still determine server access.
      const run = async (batched: boolean) => {
        const start = performance.now();
        const trace = previewTrace(start);
        let calls = 0;
        const read = async (path: string, body?: unknown) => {
          calls++;
          if (!batched) {
            requests++;
            if (path.includes("&author=")) probes++;
          }
          const res = await fetch(origin + path, {
            method: body ? "POST" : "GET",
            headers: { "x-stoke-acting-as": actor(i), ...(body ? { "content-type": "application/fhir+json" } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(10000),
          });
          assert.equal(res.status, 200, "Preview sample " + i);
          return res.json();
        };
        const single = (p: string) => read("/fhir/" + p);
        const result = await globalSearch(q, new AbortController().signal,
          {spaces, trackers, users, me, excerpts:true}, trace.observe, {
            get: batched ? actionReads(single, bundle => read("/fhir", bundle)) : single,
            agenda:p => read("/api/calendar?" + p),
            bounded:true, serverExcerpts:true,
          });
        assert(!result.failed.length && !result.invalid, "Incomplete preview sample " + i + " " + result.failed.join(","));
        const complete = performance.now() - start;
        times[Number(batched)].push({ first: trace.finish(result).first, complete, requests: calls });
        return result;
      };
      const firstRun = await run(compare && i % 2 === 1);
      if (compare) assert.deepEqual(await run(i % 2 === 0), firstRun, "Preview mismatch " + i);
      const result = firstRun;
      const pages = result.groups.find(g => g.kind === "pages");
      if (pages?.hits.some(h => h.mine)) mine++;
      if (pages?.titleNext !== undefined) overflow++;
      digest.update(JSON.stringify([q,me,result]));
    }
    for (const [index, samples] of times.entries()) {
      if (!samples.length) continue;
      const latency = (key: "first" | "complete") => {
        const sorted = samples.map(s => s[key]).filter(x => x !== undefined).sort((a, b) => a - b);
        return sorted.length ? [0.5, 0.95].map(q => Math.round(sorted[Math.floor(q * (sorted.length - 1))])) : [];
      };
      console.log(JSON.stringify({ batch: !!index, requests: samples.reduce((n, s) => n + s.requests, 0),
        withPrimary: samples.filter(s => s.first !== undefined).length,
        first: latency("first"), complete: latency("complete") }));
    }
    assert(mine && overflow, "Missing personal or overflowing results");
    console.log(JSON.stringify({samples:cases.length,authors:new Set(cases.map(x=>x.me)).size,
      requests, probes, mine, overflow, digest:digest.digest("hex")}));
    return;
  }
  if (process.argv.includes("--compare-excerpts")) {
    const sample = [...new Set([...standardQueries, "epic", ...queries])].slice(0, 100);
    for (const mode of ["pages", "issues"] as const) {
      let hits = 0, excerpts = 0, full = 0, compact = 0;
      for (const [index,q] of sample.entries()) {
        const compare = (serverExcerpts: boolean) => discover({mode, q, body:true}, spaces, users,
          async path => {
            const response = await fetch(origin + "/fhir/" + path, {
              headers: {"x-stoke-acting-as": actor(index), "accept-encoding":"gzip"},
              decompress:false, signal:AbortSignal.timeout(10000)
            });
            assert.equal(response.status, 200, mode + " sample " + index);
            const bytes = await response.bytes();
            if (serverExcerpts) compact += bytes.length;
            else full += bytes.length;
            return JSON.parse(new TextDecoder().decode(response.headers.get("content-encoding") === "gzip"
              ? Bun.gunzipSync(bytes) : bytes));
          }, {serverExcerpts, bounded:true, excerpts:true, me:actor(index), trackers});
        const baseline = await compare(false);
        const projected = await compare(true);
        assert(JSON.stringify(baseline) === JSON.stringify(projected), mode + " differing sample " + index);
        hits += projected.hits.length;
        excerpts += projected.hits.filter(h => h.excerpt).length;
      }
      assert(excerpts && compact < full);
      console.log(JSON.stringify({mode,queries:sample.length,hits,excerpts,full,compact}));
    }
    return;
  }
  // Orthogonal to --varied. Sample scopes from the actual catalog and
  // keep the random arrival, user and write streams identical across builds.
  const searchMix = process.argv.includes("--search-mix");
  const codes = searchMix ? [...new Set<string>(spaces
    .map((s: ReturnType<typeof groupToSpace>) => s.key)
    .filter((key: string) => /^[A-Z0-9.-]+$/i.test(key) &&
      parseScope("space:" + key, spaces).selected[0]?.key === key))].sort() : [];
  if (searchMix) assert(codes.length >= 6, "Need multiple spaces for mixed searches");
  function discoveryQuery(i: number) {
    const raw = queries[i % queries.length];
    if (!searchMix) return { query: raw };
    const variant = Math.floor(i / queries.length);
    const width = [0,0,0,1,1,3][variant % 6];
    const start = Math.floor(variant / 6) % codes.length;
    const scope = Array.from({ length: width }, (_, j) => codes[(start + j) % codes.length]);
    const words = raw.match(/[\p{L}\p{N}]+/gu);
    const phrase = !!(Math.floor(variant / 6 / codes.length) % 4 === 0 && words && words.length >= 2);
    const text = phrase ? JSON.stringify(words!.join(" ")) : raw;
    return { query: (width ? "space:" + scope.join(",") + " " : "") + text, shape: {width, phrase} };
  }
  const usedQueries = new Set<string>();
  // Change exactly one action per deck, leaving all other arrivals and random
  // choices intact. Sample people by comment volume without logging identity.
  const threadAuthors = process.argv.includes("--threads") ? await scopedRead(db, grant, async tx => {
    const authors: {value:string; n:number}[] = await tx`
      select value,count(*)::int as n from term
      where code='sender' and key like 'Communication/jira-%'
        and value ~ '^Practitioner/[A-Za-z0-9.-]+$'
      group by value order by n desc,value collate "C"`;
    const tiers = [authors.slice(0,10), authors.filter(a=>a.n>=20 && a.n<=200), authors.filter(a=>a.n<=5)];
    assert(tiers.every(t => t.length >= 10), "Need varied imported discussion histories");
    return tiers;
  }) : [];
  const threadTerms = [
    "FHIR", "ballot", "patient", "resource", "extension", "binding", "element", "search",
    "US Core", "ballot reconciliation", "implementation guide", "value set", "change request",
    "breaking change", "search parameter", "must support", "patient access", "backwards compatible",
  ];
  const seenThreads = new Set<string>();
  const samples: string[] = [];
  let sampleBudget = process.argv.includes("--compression") ? 16 * 1024 * 1024 : 0;
  const encoding = process.argv.includes("--identity") ? "identity" : "gzip";
  // Retain at most one synthetic current page per writer. Prior trials
  // must not make imported spaces steadily larger or change their titles.
  const writeSpace = "capacity-writes";
  if (!(await db`select from resource where key=${"Group/" + writeSpace}`).length)
    await seed(db, [{scope: "public", resource: group(writeSpace, 1, () => 0)}]);
  const outlines = await scopedRead(db, grant, tx => tx`
    select system, count(*)::int as pages,
      count(*) filter(where key not like 'Composition/cf-%' and key not like 'Composition/template-cf-%')::int as synthetic
    from term where code='@outline' and system in ('cf-fmg','cf-fhir','cf-fhiri')
    group by system order by system`);
  console.error(JSON.stringify({outlines}));
  assert(outlines.length === 3 && outlines.every((s: {synthetic:number}) => s.synthetic === 0),
    "Use a clean import. An outline in the workload is missing or contains synthetic pages.");
  let nonce = crypto.randomUUID().slice(0, 8);
  const contributions = process.argv.includes("--contributions");
  // A comment also updates the parent Task. Check the complete sampled
  // deck after fixture setup, before the first timed window. Never resample
  // an invalid target, which would silently change the comparison.
  let baseline: ReturnType<typeof commentBaseline> | undefined;
  if (contributions) {
    const selected = [...tasks, ...Array.from({ length: 400 }, (_, i) => person(i))];
    baseline = await scopedRead(db, grant, async tx => {
      function invalidFixture(index: number, reason: string): never {
        const sample = index < tasks.length ? {taskIndex:index} : {readerSlot:index-tasks.length};
        console.error(JSON.stringify({invalidCommentFixture:{...sample,reason}}));
        throw Error("Comment preflight failed. Preserve this sample and its permissions.");
      }
      await checkCommentDeck(selected, batch => checkStoredReferences(tx, batch, "public", origin + "/fhir"),
        traceComments ? index => invalidFixture(index,"reference") : undefined);
      if (traceComments) {
        const rows = await tx`select r.key,v.version,v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
          where r.key in ${tx(selected)} and r.scope='public' and not r.deleted`;
        for (const row of rows) {
          const problem = commentFixtureProblem(JSON.parse(row.body));
          if (problem) invalidFixture(selected.indexOf(row.key), problem);
        }
        return commentBaseline(tasks, rows.filter((row: {key:string}) => row.key.startsWith("Task/")));
      }
    });
    console.error(JSON.stringify({ checkedCommentTasks: tasks.length, checkedCommentReaders: 400,
      commentSampleSha256: baseline?.sampleHash }));
  }
  // Do not reuse the discovery title pool. A different deterministic
  // ordering avoids artificially raising the likelihood of an exact hit.
  const issueSamples: {summary:string; description:string}[] = sampledWrites
    ? await scopedRead(db, grant, tx => tx`
        select t.value as summary, left(w.value,4000) as narrative
        from (select key,value from term where code='summary' and key like 'Task/jira-fhir-%'
          and length(value) between 12 and 140 order by md5('write-' || key) limit 512) t
        join term w on w.key=t.key and w.code='_text' order by t.key`).then(rows =>
          rows.map(({summary,narrative}: {summary:string; narrative:string}) => ({
            summary, description: (narrative.startsWith(summary) ? narrative.slice(summary.length) : narrative).trim(),
          })).filter((row: {description:string}) => row.description.length > 0))
    : [];
  if (sampledWrites) assert(issueSamples.length >= 200, "Need imported public FHIR narratives");
  const issueNumbers = new Set<string>();
  const discussion = new Set<string>();
  const submitComment = commentActions();
  async function action(kind: string, i: number, user: number, at: number) {
    let encodedBytes = 0,
      decodedBytes = 0,
      compressed = 0,
      requests = 0;
    const endpoint = workers[user % workers.length];
    const peer = workers[(user + 1) % workers.length];
    async function api(path: string, status = 200, payload?: unknown, target = endpoint) {
      requests++;
      const r = await fetch(target + path, {
        method: payload ? "POST" : "GET",
        headers: {
          "x-stoke-acting-as": actor(user),
          "accept-encoding": encoding,
          ...(payload ? {"content-type":"application/fhir+json","idempotency-key":crypto.randomUUID()} : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
        decompress: false,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      const body = await r.bytes();
      const coding = r.headers.get("content-encoding") ?? "identity";
      assert(coding === "identity" || (encoding === "gzip" && coding === "gzip"), "Unexpected response encoding");
      const decoded = coding === "gzip" ? Bun.gunzipSync(body) : body;
      encodedBytes += body.byteLength;
      decodedBytes += decoded.byteLength;
      if (coding === "gzip") compressed++;
      if (r.status !== status) {
        if (kind === "comment") throw new CommentHttpError(r.status, decoded);
        throw Error("HTTP " + r.status + " expected " + status);
      }
      const text = new TextDecoder().decode(decoded);
      if (text.length >= 1024 && decoded.length <= sampleBudget) {
        samples.push(text);
        sampleBudget -= decoded.length;
      }
      return JSON.parse(text);
    }
    const single = (p: string) => api("/fhir/" + p);
    const get = process.argv.includes("--read-batch") && ["task", "home", "discovery"].includes(kind)
      ? actionReads(single, bundle => api("/fhir", 200, bundle))
      : single;
    const task = tasks[i % tasks.length];
    const tr = ["fhir", "cda", "hta", "baldef", "ballot", "pss", "up"][i % 7];
    const tracker = "tracker=Basic/tracker-" + tr;
    switch (kind) {
      case "access": {
        const id = user % 40;
        assert.equal((await get("Basic/load-" + id)).id, "load-" + id);
        await api("/fhir/Basic/load-" + ((id + 1) % 40), 404);
        await api("/fhir/Basic/load-40", user % 2 ? 404 : 200);
        break;
      }
      case "thread": {
        const tier = i % threadAuthors.length;
        const authors = threadAuthors[tier];
        const term = threadTerms[Math.floor(i / 3) % threadTerms.length];
        const choice = Math.floor(i / (3 * threadTerms.length));
        const author = authors[Math.floor(choice / 8) % authors.length].value;
        const independent = choice % 4 === 0;
        const phrase = choice % 8 >= 4 && term.includes(" ");
        const edge = "_has:Communication:part-of";
        const params = new URLSearchParams(independent ? {
          [edge + ":sender"]: author,
          [edge + ":payload-text"]: phrase ? JSON.stringify(term) : term,
        } : {
          _filter: edge + "[sender re " + author + " and payload-text " +
            (phrase ? "phrase " : "match ") + JSON.stringify(term) + "]",
        });
        seenThreads.add(params.toString());
        const page = await get(listingPath("Task?" + params +
          "&_sort=-modified,_id&_count=50&_total=accurate&_maxresults=50", !process.argv.includes("--full-rows")));
        assert(Number.isInteger(page.total) && page.total >= 0);
        const ids = (page.entry ?? []).map((e: {resource: {id:string}}) => e.resource.id);
        assert.equal(ids.length, Math.min(page.total, 50));
        assert.equal(new Set(ids).size, ids.length);
        return { decodedBytes, encodedBytes, requests, compressed,
          thread: {tier, independent, phrase, terms: term.split(" ").length, total: page.total} };
      }
      case "filter":
      case "tracker": {
        const useUnit = converted && i % 2 === 0;
        const f = fields[converted ? Math.floor(i / 2) % fields.length : i % 2 ? i % fields.length : Math.floor(i / 2) % 24];
        const q =
          kind === "filter"
            ? useUnit ? unitFilter(units[Math.floor(i / 2) % units.length].value)
              : "field=" + encodeURIComponent(f.system + "|" + f.value)
            : tracker + "&status:not=completed,cancelled";
        const r = await get(
          listingPath(
            "Task?" +
              q +
              "&_sort=" +
              sorts[Math.floor(i / 7) % 7] +
              ",_id&_count=50&_offset=0&_total=accurate&_maxresults=50",
            !process.argv.includes("--full-rows")
          )
        );
        if (converted && kind === "filter") assert(r.total > 0, "Empty sampled filter");
        assert.equal(r.entry?.length ?? 0, Math.min(r.total, 50));
        break;
      }
      case "task": {
        if (process.argv.includes("--issue-detail")) {
          const detail = await issueDetail(task, {spaces, trackers, users, me: actor(user)}, endpoint, single);
          return { decodedBytes, encodedBytes, requests, compressed, detail };
        }
        const [issue] = await Promise.all([
          get(task),
          get("Communication?part-of=" + task + "&_count=50"),
          get("DocumentReference?related=" + task + "&_count=50"),
        ]);
        assert.equal("Task/" + issue.id, task);
        break;
      }
      case "history":
        assert((await get(task + "/_history?_count=20")).entry.length);
        break;
      case "page":
        assert.equal("Composition/" + (await get(pages[i % pages.length])).id, pages[i % pages.length]);
        break;
      case "facets":
        assert(
          (await get("Task?" + tracker + "&_summary=count&_facet=business-status")).resourceType === "Bundle"
        );
        break;
      case "workspace": {
        const catalog = await workspaceCatalog(single, endpoint);
        assert(catalog.users.has(actor(user)), "Signed-in account missing from directory");
        assert(catalog.spaces.length && catalog.trackers.length, "Empty workspace catalog");
        break;
      }
      case "home":
        await Promise.all([
          get("Task?_sort=-modified,_id&_count=8&_total=none&_maxresults=8"),
          get(
            "Composition?type=wiki-page&status=amended,final&category:not=archived&_sort=-date&_count=9&_elements=id,title,subject,date&_total=none&_maxresults=9"
          ),
        ]);
        break;
      case "outline":
        await get("Group/" + ["cf-fmg", "cf-fhiri", "cf-fhir"][i % 3] + "/$outline");
        break;
      case "calendar": {
        const day = Date.UTC(2026, 10, 1) + (i % 60) * 86400000;
        await api(
          "/api/calendar?from=" +
            new Date(day).toISOString() +
            "&to=" +
            new Date(day + 14 * 86400000).toISOString()
        );
        break;
      }
      case "discovery": {
        const { query, shape } = discoveryQuery(i);
        usedQueries.add(query);
        const trace = previewTrace(at);
        const signal = new AbortController().signal;
        const context = { spaces, trackers, users, me: actor(user), excerpts: !process.argv.includes("--no-excerpts") };
        const io = {
          get, agenda: (p: URLSearchParams) => api("/api/calendar?" + p), bounded: true,
          issueDiscovery: !process.argv.includes("--narrative-only"),
          payloadText: true,
          typedElements: !process.argv.includes("--full-includes"),
          serverExcerpts: !process.argv.includes("--full-bodies"),
        };
        const r = await globalSearch(query, signal, context, trace.observe, io);
        if (r.invalid) throw Error("Invalid discovery scope");
        if (r.failed.length) throw Error("Incomplete " + r.failed.join(","));
        const preview = trace.finish(r);
        if (!process.argv.includes("--expand-search"))
          return { decodedBytes, encodedBytes, requests, compressed, shape, preview };
        const complete = performance.now() - at;
        const expansion = await expandSearch(query, r, Math.floor(i / queries.length), signal, context,
          (s, _, ctx, cursor, pinnedCount) => discover(s, spaces, users, get, {...ctx, ...io, cursor, pinnedCount}));
        return { decodedBytes, encodedBytes, requests, compressed, shape, preview: {...preview, complete}, expansion };
      }
      case "create": {
        const form = await get(converted ? "Task/$populate?tracker=FHIR" : "Task/$populate?tracker=FHIR&space=FMG");
        const sample = sampledWrites ? issueSamples[i % issueSamples.length] : undefined;
        const response = await api("/fhir/Task/$create", converted ? 200 : 201,
          converted ? trackerSubmission(form, sample) : issueSubmission(form, sample));
        if (converted) assert(response.type === "transaction-response" && response.entry?.[0]?.resource?.resourceType === "Task");
        const created = converted ? response.entry[0].resource : response;
        if (sample) assert(created.description === sample.summary, "Sampled summary did not round-trip");
        const number = created.identifier[0].value;
        assert(/^FHIR-\d+$/.test(number) && !issueNumbers.has(number), "Duplicate or invalid issue key");
        issueNumbers.add(number);
        const seen = await api("/fhir/Task/" + created.id, 200, undefined, peer);
        assert.equal(seen.identifier[0].value, number);
        assert.equal(seen.description, created.description);
        break;
      }
      case "comment": {
        // Some users converge on the same discussion. Others open unrelated
        // imported issues. Verify the comment and derived Task at another worker.
        const { ref } = commentTarget(tasks, i);
        const message = "Review " + nonce + " " + i;
        const comment = await submitComment(ref, actor(user), message,
          resource => api("/fhir/Communication", 201, resource),
          key => api("/fhir/"+key, 200, undefined, peer));
        if (!comment.failures.length) discussion.add(ref);
        const error = comment.failures.length ? "Comment action failed" : undefined;
        return { decodedBytes, encodedBytes, requests, compressed, error, comment };
      }
      case "write": {
        const resource = pageComposition({
          id: "capacity-note-" + user,
          space: writeSpace,
          author: actor(user),
          title: "Load notes " + nonce + " " + i,
          sections: [{ markdown: "Decisions and actions. ".repeat(1000) }],
        });
        const key = "Composition/" + resource.id;
        await transaction(
          db,
          { scope: "public", actor: person(user) },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [{ resource, request: { method: "PUT", url: key } }],
          }
        );
        assert.equal((await get(key)).title, resource.title);
        break;
      }
    }
    return { decodedBytes, encodedBytes, requests, compressed };
  }
  const schedule = arrivalSchedule(Number(process.env.STOKE_CAPACITY_SEED ?? 1347), {
    rate, seconds, wave, contributions, threads: process.argv.includes("--threads"),
    workspace: process.argv.includes("--workspace-load"),
  });
  // Keep sampling, fixture scans and DB connections outside the restart.
  // The random stream continues across windows. Reverse their order to
  // compare the same queries on a fresh process and an established one.
  const phases = restart
    ? ["initial", ...(process.argv.includes("--restart-first") ? ["restart", "warm"] : ["warm", "restart"])]
    : [undefined];
  for (const phase of phases) {
    if (phase === "restart") {
      // The previous window drained. Keep the first worker and its SQL
      // pool intact to measure a mixed warm/fresh pair after replacement.
      if (restartOne) {
        assert.equal(children.length, 2);
        const second = children.pop()!;
        second.kill();
        await second.exited;
        await startWorker(workers[1]!);
      } else {
        await stopWorkers();
        for (const worker of workers) await startWorker(worker);
      }
    }
    // Matched restart comparisons keep actors, search terms and arrival
    // times fixed. Give writes fresh content even when the stream repeats.
    if (process.argv.includes("--repeat-arrivals")) {
      nonce = crypto.randomUUID().slice(0, 8);
    }
    const before = process.argv.includes("--io") ? await ioSample(db) : undefined;
    if (phase) console.error(JSON.stringify({phase, startedAt: Date.now(), restartOne}));
    usedQueries.clear();
    seenThreads.clear();
    discussion.clear();
    await measure(phase);
    if (before) console.error(JSON.stringify({phase, databaseIO:ioDifference(before, await ioSample(db))}));
  }
  async function measure(phase?: string) {
    const previousCreates = issueNumbers.size;
    const start = performance.now(),
      work: Promise<void>[] = [];
    // A separate sequential writer switches the sole member. Check the
    // committed state via the app before allowing the next switch.
    const rotate = async () => {
      let changes = 0;
      while (performance.now() - start < (seconds - 1) * 1000) {
        const who = ++changes % 2;
        await transaction(
          db,
          { scope: authorityScope, actor: "fixture" },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              { resource: group(rotation, 1, () => who), request: { method: "PUT", url: "Group/" + rotation } },
            ],
          }
        );
        for (const worker of workers) for (const reader of [who, 1 - who]) {
          const r = await fetch(worker + "/fhir/Basic/" + rotation, {
            headers: { "x-stoke-acting-as": actor(reader) },
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          });
          await r.body?.cancel();
          assert.equal(r.status, reader === who ? 200 : 404, "Unexpected access after member replacement");
        }
        await Bun.sleep(1000);
      }
      return changes;
    };
    const rotationResult = churn ? rotate().catch((e: unknown) => ({ failure: e })) : 0;
    for (const { kind, i, user, scheduled, j } of schedule(process.argv.includes("--repeat-arrivals"))) {
      const at = start + scheduled;
      const delay = at - performance.now();
      if (delay > 0) await Bun.sleep(delay);
      const lag = performance.now() - at;
      const trace = baseline && kind === "comment" ? { commentTarget: baseline.trace(i, actor(user)) } : undefined;
      work.push(
        (async () => {
          try {
            const result = await action(kind, i, user, at);
            if ("error" in result && result.error) process.exitCode = 1;
            console.log(JSON.stringify({ kind, phase, j, readerSlot: user, scheduled, lag, ms: performance.now() - at, ...trace, ...result }));
          } catch (e) {
            console.log(
              JSON.stringify({ kind, phase, j, readerSlot: user, scheduled, lag, ms: performance.now() - at, ...trace, error: kind === "comment" ? "Unexpected comment failure" : String(e).slice(0, 100) })
            );
            process.exitCode = 1;
          }
        })()
      );
    }
    await Promise.all(work);
    console.error(JSON.stringify({distinctDiscoveryQueries:usedQueries.size, distinctThreadQueries:seenThreads.size, workers:workers.length,
      created:issueNumbers.size - previousCreates, discussions:discussion.size}));
    const wallSeconds = (performance.now() - start) / 1000;
    const changes = await rotationResult;
    if (typeof changes !== "number") throw changes.failure;
    console.error(JSON.stringify({ phase, rate, seconds, actions: work.length, wallSeconds, changes, encoding, wave }));
  }
  if (process.argv.includes("--compression")) {
    const { compareCompression } = await import("./engine-compression-check");
    console.error(JSON.stringify(compareCompression(samples)));
  }
  }
} finally {
  await stopWorkers();
  await db.close();
}
