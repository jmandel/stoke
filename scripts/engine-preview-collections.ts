// Offline index transition only. Install the site's reviewed archive separately.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { upgradeCollections } from "../src/engine/generations/collections";

const [mode, ...extra] = process.argv.slice(2);
const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
assert(process.env.STOKE_DEMO === "1" && url.hostname === "127.0.0.1" &&
  ["postgres:", "postgresql:"].includes(url.protocol) &&
  /^\/journey_[a-f0-9]{32}$/.test(url.pathname) && !url.search && !url.hash && !extra.length &&
  (mode === "--check" || mode === "--install"), "Expected isolated preview and --check or --install");
const db = new SQL(url.href, { max: 1 });
try {
  const result = mode === "--install"
    ? await db.begin(tx => upgradeCollections(tx, true))
    : await db.begin("isolation level repeatable read read only", tx => upgradeCollections(tx));
  console.log(JSON.stringify(result));
} finally {
  await db.close();
}
