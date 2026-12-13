import { expect, test } from "bun:test";
import { searchConcurrency } from "./searchConcurrency";

test("expensive searches queue behind cold list misses while point reads and attendance pass", async () => {
  const run = searchConcurrency(2);
  const recorded: string[] = [];
  const { promise, resolve } = Promise.withResolvers<void>();
  const a = run("Task?_sort=-modified", () => promise);
  const b = run("Composition?title%3Acontains=minutes", () => promise);
  const pending = run("Task?summary:contains=test", async () => recorded.push("waited"));
  for (const path of [
    "Task/1",
    "Task?identifier=FHIR-1",
    "QuestionnaireResponse?questionnaire=x",
    "Communication?_sort=-sent",
    "Questionnaire/wgm-a",
  ]) {
    await run(path, async () => recorded.push(path));
  }
  expect(recorded).toHaveLength(5);
  resolve();
  await Promise.all([a, b, pending]);
  expect(recorded.at(-1)).toBe("waited");
});

test("a failed request releases its slot in arrival order", async () => {
  const run = searchConcurrency(1);
  const path = "Task?tracker=Basic/tracker-fhir&_sort=modified";
  const order: number[] = [];
  const jobs = [1, 2, 3].map((i) =>
    run(path, async () => {
      order.push(i);
      if (i === 1) throw Error("upstream");
      await Bun.sleep(1);
      order.push(i);
      return i;
    }),
  );
  expect((await Promise.allSettled(jobs)).map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  expect(order).toEqual([1, 2, 2, 3, 3]);
});

test("queued abandonment leaves the next request eligible and never calls HAPI", async () => {
  const run = searchConcurrency(1, 30);
  const path = "Task?_sort=modified";
  const block = Promise.withResolvers<string>();
  const holder = run(path, () => block.promise);
  const caller = new AbortController();
  let calls = 0;
  const load = async () => ++calls;
  const first = run(path, load, caller.signal);
  caller.abort();
  expect(await first).toBeUndefined();
  expect(await run(path, load)).toBeUndefined();
  const next = run(path, load);
  block.resolve("done");
  await holder;
  expect(await next).toBe(1);
});

test("a shared search can be dropped only when its last caller disconnects", async () => {
  const { readCache } = await import("./readCache");
  const cache = readCache({ warm: false });
  const first = new AbortController(),
    second = new AbortController();
  const waiting = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const read = (client: AbortController) =>
    cache.get(
      "search",
      ["*"],
      async (cancel) => {
        signal = cancel;
        await waiting.promise;
        return { status: 503, headers: [] };
      },
      false,
      client.signal,
    );
  const a = read(first),
    b = read(second);
  first.abort();
  expect(signal?.aborted).toBe(false);
  second.abort();
  expect(signal?.aborted).toBe(true);
  const again = read(new AbortController());
  expect(signal?.aborted).toBe(false);
  waiting.resolve();
  expect((await Promise.all([a, b, again])).map((r) => r.how)).toEqual(["miss", "coalesced", "miss"]);
});

const suggestion = "Task?_sort=-modified&summary%3Acontains=minutes&_elements=identifier,description&_count=16";
const list = "Task?_sort=-modified,_id&_count=50&_offset=0&_total=accurate";
test("a busy palette gets two bursts before each waiting list without reserving capacity", async () => {
  const run = searchConcurrency(2);
  const gate = Promise.withResolvers<void>();
  const order:string[] = [];
  const results = [0,1].map(i => run(list, async () => {order.push("L"+i);await gate.promise}));
  expect(order).toEqual(["L0","L1"]);
  const queue = (path:string, id:string) => results.push(run(path,async()=>{order.push(id)}));
  queue(list,"L2");
  queue(suggestion.replace("_count=16","_count=50"),"L3");
  queue(suggestion+"&_total=accurate","L4");
  queue(suggestion,"S1");
  queue("Composition?_elements=title&title:contains=sample&_count=24","S2");
  queue("Questionnaire?_elements=title&title:contains=sample&_count=8","S3");
  for(let i=4;i<=15;i++)queue(suggestion,"S"+i);
  gate.resolve();
  await Promise.all(results);
  expect(order).toEqual(["L0","L1","S1","S2","S3","S4","S5","S6","L2","S7","S8","S9","S10","S11","S12","L3","S13","S14","S15","L4"]);
});

test("abandoned suggestions never consume a turn or stall a waiting list", async () => {
  const run=searchConcurrency(1);
  const gate=Promise.withResolvers<void>();
  const holder=run(list,()=>gate.promise);
  const cancel=new AbortController();
  const jobs=[run(list, async()=>42),run(suggestion,async()=>{throw Error("abandoned")},cancel.signal)];
  cancel.abort();
  gate.resolve();
  await holder;
  expect(await Promise.all(jobs)).toEqual([42,undefined]);
});

test("older work in either queue has priority once a quarter of its wait budget is gone", async () => {
  let time = 0;
  const run = searchConcurrency(1, 4000, () => time);
  const gate = Promise.withResolvers<void>();
  const holder = run(list, () => gate.promise);
  const order: number[] = [];
  const jobs = [list, suggestion, list, suggestion].map((path, i) => {
    time = i * 20;
    return run(path, async () => order.push(i));
  });
  time = 1200;
  gate.resolve();
  await Promise.all([holder, ...jobs]);
  expect(order).toEqual([0, 1, 2, 3]);
});
