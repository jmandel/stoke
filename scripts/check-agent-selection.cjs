// Disposable rehearsal only. Never expose the copied prompt or its bearer credential.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879",
  f = origin + "/fhir/";
const headers = { "x-stoke-acting-as": "u-you" };
const get = async (url) => {
  assert.equal(new URL(url).origin, origin);
  const r = await fetch(url, { redirect: "error" });
  assert(r.ok, "read " + r.status);
  return r.json();
};
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  let grant;
  try {
    const p = await browser.newPage({ viewport: { width: 1366, height: 880 } });
    p.setDefaultTimeout(14000);
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await p.addInitScript(() => {
      localStorage.setItem("stoke.person", "u-you");
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (t) => {
            window.promptText = t;
          },
        },
      });
    });
    const q = "tracker = FHIR AND done = false ORDER BY updated DESC";
    await p.goto(origin + "/issues?q=" + encodeURIComponent(q));
    const checks = p.locator(".iq-table tbody input[type=checkbox]");
    await checks.nth(2).waitFor();
    const selected = [];
    for (const n of [0, 1]) {
      const c = checks.nth(n);
      selected.push((await c.getAttribute("aria-label")).split(" ")[1]);
      await c.check();
    }
    const button = (name) => p.getByRole("button", { name, exact: true });
    await button("Agent").click();
    const dialog = p.getByRole("dialog", { name: "Agent instructions" });
    await dialog.locator("summary").click();
    const full = await dialog.locator("pre").innerText();
    assert(full.includes(q));
    assert(!full.includes("selected revisions"));
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await button("Agent for selection").click();
    const task = "Compare the work groups on these issues and ask each reporter to confirm the agenda.";
    await dialog.getByLabel("Task").fill(task);
    const access = dialog.getByLabel("Access");
    const scope = await access.locator('option[value^="issues:"]').getAttribute("value");
    const ids = scope.slice(7).split(",");
    assert.equal(ids.length, 2);
    await access.selectOption(scope);
    const create = p.waitForResponse(
      (r) => r.url() === origin + "/auth/agent-tokens" && r.request().method() === "POST",
    );
    await button("Create token & copy").click();
    const result = await create;
    assert(result.ok(), "token grant " + result.status());
    grant = await result.json();
    await dialog.waitFor({ state: "hidden" });
    const prompt = await p.evaluate(() => {
      const t = window.promptText;
      delete window.promptText;
      return t;
    });
    assert(prompt.includes(task) && prompt.includes(scope) && prompt.includes(grant.token));
    assert(!prompt.includes(q));
    for (const [n, id] of ids.entries()) assert(prompt.includes(selected[n] + " · Task/" + id + "/_history/"));
    const url = prompt.match(/^GET (\S+\/fhir\/Task\?\S+)/m)?.[1];
    assert(url);
    const targets = await get(url);
    assert.deepEqual(targets.entry.map((e) => e.resource.id).sort(), [...ids].sort());
    const other = (await get(f + "Task?_count=10&_elements=id")).entry
      .map((e) => e.resource.id)
      .find((id) => !ids.includes(id));
    assert(other);
    const comment = (id) =>
      fetch(f + "Communication", {
        method: "POST",
        headers: {
          authorization: "Bearer " + grant.token,
          "content-type": "application/fhir+json",
          prefer: "return=representation",
        },
        redirect: "error",
        body: JSON.stringify({
          resourceType: "Communication",
          status: "completed",
          partOf: [{ reference: "Task/" + id }],
          payload: [{ contentString: "Rehearsal only · selected issue handoff" }],
        }),
      });
    assert.equal((await comment(other)).status, 403);
    for (const id of ids) {
      const r = await comment(id);
      assert(r.ok, "comment " + r.status);
      const saved = await r.json();
      assert.equal(saved.partOf[0].reference, "Task/" + id);
      const prov = await get(f + "Provenance?target=Communication/" + saved.id);
      assert(JSON.stringify(prov).includes("Device/" + grant.device));
    }
    console.log(
      "Full query and selected revisions distinguished, custom task copied, two comments attributed, unselected issue refused",
    );
  } finally {
    try {
      if (grant?.token) {
        assert(
          (
            await fetch(origin + "/auth/agent-tokens/" + grant.id + "/revoke", {
              method: "POST",
              headers,
              redirect: "error",
            })
          ).ok,
        );
        assert.equal(
          (await fetch(f + "Task?_count=1", { headers: { authorization: "Bearer " + grant.token }, redirect: "error" }))
            .status,
          401,
        );
      }
    } finally {
      await browser.close();
    }
  }
})();
