// Diagnostic only. Generate a navigation task *from* each plausible annual
// minutes index and measure first-page coverage, independently of the blind
// review. This intentionally stresses saturated title windows.
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { rankMatches, titleWindow } from "../../client/rank";
import protocol from "./queries.json";

const pages: { title: string; date: string; to: string; lower: string }[] = [];
const input = createReadStream(join(process.argv[2], "export.ndjson.gz")).pipe(createGunzip());
for await (const line of createInterface({ input })) {
  const r = JSON.parse(line);
  if (r.resourceType === "Composition" && /minutes/i.test(r.title)) {
    pages.push({ title: r.title, date: r.date, to: "/" + r.id, lower: r.title.toLowerCase() });
  }
}
pages.sort((a,b) => b.date.localeCompare(a.date) || a.to.localeCompare(b.to));
const now = Date.parse(protocol.now);
const counts = { probes: 0, beyondTwenty: 0, narrowTopTen: 0, wideTopTen: 0, wideFirst: 0 };
for (const page of pages) {
  const title = page.lower;
  if (!/\b202[0-6]\b/.test(title) || /\b\d{1,2}\b|\d{8}/.test(title)) continue;
  const words = title.split(/\s+/);
  if (words.length > 6) continue;
  const short = words.filter(w => !["meeting", "fhir", "cc", "call", "conference"].includes(w));
  if (short.length < 3) continue;
  const candidates = pages.filter(p => short.every(w => p.lower.includes(w)));
  if (candidates.length <= 20) continue;
  const q = short.join(" ");
  const rank = (limit: number) =>
    rankMatches(candidates.slice(0, limit), q, [], now).slice(0, 10).indexOf(page);
  counts.probes++;
  if (candidates.indexOf(page) >= 20) counts.beyondTwenty++;
  if (rank(20) >= 0) counts.narrowTopTen++;
  const next = rank(titleWindow(q, 20));
  if (next >= 0) counts.wideTopTen++;
  if (next === 0) counts.wideFirst++;
}
console.log(counts);
