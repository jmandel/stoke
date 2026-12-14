import { expect, test } from "bun:test";
import { chunkSize, PackedHits } from "./hits";

test("snapshot windows agree with flat ordered references around chunk boundaries", () => {
  const rows = Array.from({ length: 2 * chunkSize + 17 }, (_, i) => ({
    key: "Task/" + crypto.randomUUID(),
    version: i + 1,
  }));
  const hits = new PackedHits();
  for (let i = 0; i < rows.length; i += chunkSize)
    hits.append(rows.slice(i, i + chunkSize));
  expect(hits.length).toBe(rows.length);
  expect(hits.bytes).toBeLessThan(JSON.stringify(rows).length);
  for (const start of [
    0,
    1,
    chunkSize - 1,
    chunkSize,
    chunkSize + 1,
    2 * chunkSize - 11,
    rows.length,
    rows.length + 1,
  ]) {
    for (const width of [0, 1, 50, 1000, rows.length])
      expect(hits.slice(start, start + width)).toEqual(
        rows.slice(start, start + width)
      );
  }
  expect(() => hits.append(rows.slice(0, 1))).toThrow("boundary");
});
