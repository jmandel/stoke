// bun scripts/engine-hits-bench.ts. Isolate packing and decoding from SQL,
// hydration and networking. Counts refer to encoded bytes, not process RSS.
import { strict as assert } from "node:assert";
import { PackedHits, chunkSize } from "../src/engine/search/hits";
import { createHash } from "node:crypto";

for (const shape of ["sequential", "hashed"]) {
  const rows = Array.from({ length: 100000 }, (_, i) => ({
    key:
      "Task/" +
      (shape === "sequential"
        ? "FHIR-" + i
        : createHash("sha256").update(String(i)).digest("hex").slice(0, 36)),
    version: 1 + (i % 23),
  }));
  const jsonBytes = Buffer.byteLength(JSON.stringify(rows));
  const packed = new PackedHits();
  const start = performance.now();
  for (let i = 0; i < rows.length; i += chunkSize)
    packed.append(rows.slice(i, i + chunkSize));
  const packMs = performance.now() - start;
  const samples = [];
  for (let i = 0; i < 500; i++) {
    const at = (i * 7919) % (rows.length - 50);
    const before = performance.now();
    const page = packed.slice(at, at + 50);
    samples.push(performance.now() - before);
    assert.deepEqual(page, rows.slice(at, at + 50));
  }
  samples.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      shape,
      rows: rows.length,
      jsonBytes,
      packedBytes: packed.bytes,
      packMs,
      page50p95Ms: samples[474],
    })
  );
}
