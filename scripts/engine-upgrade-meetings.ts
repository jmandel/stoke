// Offline generation 15..19 -> 20 index & schema transition for Meetings SearchParameters,
// SQL-native resource_owner_task RLS, current_reference B-tree, and WG appointment_rows isolation.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { upgradeMeetings, upgradeMeetingsOnline } from "../src/engine/generations/meetings";

const [mode, ...extra] = process.argv.slice(2);
const dsn = process.env.STOKE_ENGINE_DSN || process.env.STOKE_ENGINE_REHEARSAL;
assert(dsn, "Expected STOKE_ENGINE_DSN or STOKE_ENGINE_REHEARSAL");
const url = new URL(dsn);
assert(
  process.env.STOKE_DEMO === "1" &&
    url.hostname === "127.0.0.1" &&
    ["postgres:", "postgresql:"].includes(url.protocol) &&
    /^\/journey_[a-f0-9]{32}$/.test(url.pathname) &&
    !url.search &&
    !url.hash &&
    !extra.length &&
    (mode === "--check" || mode === "--install"),
  "Expected isolated preview and --check or --install",
);
const db = new SQL(url.href, { max: 2, idleTimeout: 0 });
try {
  const result =
    mode === "--install"
      ? await upgradeMeetingsOnline(db)
      : await db.begin("isolation level repeatable read read only", (tx) => upgradeMeetings(tx, false));
  console.log(JSON.stringify(result));
} finally {
  await db.close();
}
