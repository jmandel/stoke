import { expect, test } from "bun:test";
import { positionTotals } from "./positions";
test("counts submissions independently of the item and separates withdrawals", () => {
  const v = {
    id: "a",
    status: "closed",
    fields: { itemvote: ["Affirmative"], ballotvote: ["Negative"] },
  };
  expect(positionTotals([v, v], "ballotvote")).toBe("1 negative");
  expect(positionTotals([v, { ...v, id: "b", status: "withdrawn" }], "itemvote")).toBe(
    "1 affirmative · 1 withdrawn"
  );
});
