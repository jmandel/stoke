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
