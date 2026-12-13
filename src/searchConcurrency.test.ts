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
