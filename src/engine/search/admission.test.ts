import { expect, test } from "bun:test";
import { requestPoolSize, searchBudget } from "./admission";

test("search ceiling can reduce concurrency while preserving room for other traffic", () => {
  expect(searchBudget()(10)).toBe(5);
  expect(searchBudget("2")(10)).toBe(2);
  expect(searchBudget("10")(5)).toBe(2);
  expect(searchBudget("2")(1)).toBe(1);
  for (const invalid of ["", "-1", "0", "2.5", "2x", "9007199254740992"])
    expect(() => searchBudget(invalid)).toThrow("STOKE_ENGINE_SEARCH_LIMIT");
});

test("request pool limits cover unscheduled work as well as searches", () => {
  expect(requestPoolSize()).toBe(10);
  expect(requestPoolSize("4")).toBe(4);
  expect(searchBudget("8")(requestPoolSize("4"))).toBe(2);
  expect(searchBudget()(requestPoolSize("2"))).toBe(1);
  for (const invalid of ["", "-1", "0", "1", "2.5", "4x", "1e2", "9007199254740992"])
    expect(() => requestPoolSize(invalid)).toThrow("STOKE_ENGINE_POOL_SIZE");
});
