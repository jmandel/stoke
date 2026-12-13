// Rehearsal only. Keep a peer online while a second tab loses its cleanup
// requests. Inspect just these tabs' Subscription IDs, even during other tests.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
const account = "sim-ballot-b";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function active() {
  const r = await fetch(origin + "/fhir/Subscription?status=active", {
    headers: { "x-stoke-acting-as": account },
    redirect: "error",
  });
  assert(r.ok);
  return new Set(((await r.json()).entry || []).map((e) => e.resource.id));
}
async function until(fn, timeout, why) {
  const end = Date.now() + timeout;
  do {
    if (await fn()) return;
    await pause(500);
  } while (Date.now() < end);
  throw Error(why);
}
(async () => {
  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
  });
  try {
    async function open() {
      const p = await browser.newPage();
      const ids = new Set();
      let stream = false;
      await p.addInitScript(
        (account) => localStorage.setItem("stoke.person", account),
        account
      );
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(origin + "/")
          ? r.continue()
          : r.abort()
      );
      p.on("response", async (r) => {
        if (
          r.url() === origin + "/fhir/Subscription" &&
          r.request().method() === "POST" &&
          r.ok()
        ) {
          const s = await r.json().catch(() => null);
          if (s?.id) ids.add(s.id);
        }
        if (r.url().startsWith(origin + "/fhir/$stream?") && r.ok())
          stream = true;
      });
      await p.goto(origin + "/pages/cf-498545302", {
        waitUntil: "domcontentloaded",
      });
      await until(
        () => stream && ids.size >= 1,
        15000,
        "did not subscribe and attach"
      );
      await pause(700);
      return { p, ids };
    }
    const peer = await open(),
      lost = await open();
    const live = await active();
    const stillLive = ({ ids }) => [...ids].filter((id) => live.has(id));
    const kept = stillLive(peer),
      gone = stillLive(lost);
    assert(kept.length >= 1 && gone.length >= 1);
    await lost.p.route("**/fhir/Subscription/*", (r) =>
      r.request().method() === "DELETE" ? r.abort() : r.continue()
    );
    await lost.p.close();
    const start = Date.now();
    await pause(2500);
    const grace = await active();
    assert(
      gone.every((id) => grace.has(id)),
      "lost the reconnect grace"
    );
    await until(
      async () => {
        const now = await active();
        assert(
          kept.every((id) => now.has(id)),
          "active peer lost a subscription"
        );
        return gone.every((id) => !now.has(id));
      },
      165000,
      "abandoned subscriptions outlived the grace period plus one sweep"
    );
    console.log(
      "Detached IDs removed",
      gone.length,
      "after",
      Math.round((Date.now() - start) / 1000),
      "seconds. Connected IDs retained",
      kept.length
    );
    await peer.p.goto("about:blank");
    await until(
      async () => {
        const now = await active();
        return kept.every((id) => !now.has(id));
      },
      8000,
      "pagehide failed to release the live subscriptions"
    );
    console.log("Normal navigation released the remaining IDs.");
  } finally {
    await browser.close();
  }
})();
