// Rehearsal only. Never advance a tracker counter on the shared demo.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
const headers = {
  "x-stoke-acting-as": "u-you",
  "content-type": "application/fhir+json",
  accept: "application/fhir+json",
};
const title = "Creation retry " + crypto.randomUUID();
const get = async (path) => {
  const response = await fetch(origin + "/fhir/" + path, { headers, redirect: "error" });
  assert(response.ok, path + " " + response.status);
  return response.json();
};
const post = (body) =>
  fetch(origin + "/fhir/Task/$create", { method: "POST", headers, redirect: "error", body: JSON.stringify(body) });
const counter = async () => {
  const trackers = await get("Basic?identifier=PSS&_count=10");
  const tracker = trackers.entry.find((e) => e.resource.code?.coding?.some((c) => c.code === "tracker")).resource;
  return tracker.extension.find((x) => x.url.endsWith("/tracker-counter")).valueInteger;
};
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  const created = new Set();
  try {
    const p = await b.newPage({ viewport: { width: 390, height: 840 }, hasTouch: true });
    p.setDefaultTimeout(11000);
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    const before = await counter();
    let body;
    await p.route(
      "**/Task/$create",
      async (route) => {
        body = route.request().postDataJSON();
        const results = await Promise.all(Array.from({ length: 4 }, () => post(body)));
        const statuses = results.map((x) => x.status);
        const tasks = await Promise.all(results.map((r) => r.json()));
        for (const x of tasks) if (x.description === title) created.add(x.id);
        console.log("Concurrent responses", statuses);
        assert.deepEqual(statuses.sort(), [200, 200, 200, 201]);
        assert.equal(created.size, 1);
        assert(tasks.every((t) => t.id === tasks[0].id));
        // The transaction succeeded but the browser never saw a response.
        await route.abort("failed");
      },
      { times: 1 },
    );
    await p.goto(origin + "/issues/new?tracker=PSS&space=FHIRI&type=project-scope-statement");
    const field = p.getByLabel("Summary", { exact: true }).first();
    await field.fill(title);
    const create = p.locator(".iq-create form button.primary");
    await create.click();
    await p.locator(".iq-create form [role=alert]").first().waitFor();
    assert.equal(await field.inputValue(), title);
    const response = p.waitForResponse((r) => r.url().endsWith("/Task/$create"));
    await create.click();
    const r = await response;
    assert.equal(r.status(), 200);
    const task = await r.json();
    assert(created.has(task.id));
    await p.waitForURL("**/browse/PSS-*");
    assert.equal(await counter(), before + 1);
    const ref = "Task/" + task.id;
    const qr = await get("QuestionnaireResponse?subject=" + ref);
    assert.equal(qr.entry.length, 1);
    assert.equal(qr.entry[0].resource.meta.versionId, "1");
    const prov = await get("Provenance?target=" + ref);
    assert.equal(prov.entry.length, 1);
    assert(
      prov.entry[0].resource.target.some((t) =>
        t.reference.startsWith("QuestionnaireResponse/" + qr.entry[0].resource.id),
      ),
    );
    const changed = structuredClone(body);
    changed.parameter
      .find((x) => x.name === "questionnaireResponse")
      .resource.item.find((x) => x.linkId === "summary").answer[0].valueString += " changed";
    assert.equal((await post(changed)).status, 409);
    assert.equal(await counter(), before + 1);
    console.log("One counter increment, Task, creation response and Provenance. Changed payload refused.");
  } finally {
    await b.close();
    for (const id of created) {
      const task = await get("Task/" + id);
      assert.equal(task.description, title);
      const r = await fetch(origin + "/fhir/Task/" + id, { method: "DELETE", headers, redirect: "error" });
      assert(r.ok, "cleanup " + r.status);
    }
  }
})();
