import { expect, test } from "bun:test";
import { warmWorkspace } from "./warmWorkspace";
test("warm outlines serially and keep serving when one scan fails", async () => {
  const calls: string[] = [],
    errors: string[] = [];
  let active = 0,
    max = 0;
  await warmWorkspace(
    "a, b,a,../foo?x,c",
    async () => {
      throw Error("down");
    },
    async (id) => {
      calls.push(id);
      max = Math.max(max, ++active);
      await Promise.resolve();
      active--;
      if (id === "b") throw Error("scan failed");
      return "[]";
    },
    (kind) => errors.push(kind),
  );
  expect(calls).toEqual(["a", "b", "c"]);
  expect(max).toBe(1);
  expect(errors.sort()).toEqual(["invalid Group id", "outline", "people"]);
});
test("disabled warming does no background reads", async () => {
  let calls = 0;
  const read = async () => String(++calls);
  await warmWorkspace("off", read, read, () => calls++);
  expect(calls).toBe(0);
});
