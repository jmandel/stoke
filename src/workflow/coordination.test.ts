import { expect, test } from "bun:test";
import { workflowCoordination } from "./coordination";

test("ordinary issues run concurrently, queued workflow changes see earlier issues and later issues use the new workflow", async () => {
  const gate = workflowCoordination();
  const order: string[] = [];
  let finish!: () => void;
  const blocker = new Promise<void>((done) => {
    finish = done;
  });
  const first = gate.issue(async () => {
    order.push("first");
    await blocker;
    order.push("issued");
  });
  const second = gate.issue(async () => order.push("second"));
  const change = gate.definition(async () => order.push("definition"));
  const late = gate.issue(async () => order.push("later"));
  const restore = gate.definition(async () => order.push("restore"));
  const end = gate.issue(async () => order.push("after"));
  await second;
  expect(order).toEqual(["first", "second"]);
  finish();
  await Promise.all([first, change, late, restore, end]);
  expect(order).toEqual(["first", "second", "issued", "definition", "later", "restore", "after"]);
});
test("failed reads and writes always release the queue", async () => {
  const gate = workflowCoordination();
  const first = gate.issue(async () => {
    throw Error("bad issue");
  });
  const second = gate.definition(async () => {
    throw Error("bad definition");
  });
  const last = gate.issue(async () => true);
  expect((await Promise.allSettled([first, second, last])).map((x) => x.status)).toEqual([
    "rejected",
    "rejected",
    "fulfilled",
  ]);
});
