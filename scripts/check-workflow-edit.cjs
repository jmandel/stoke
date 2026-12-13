// Bun + playwright-core. Only creates uniquely named fixtures in rehearsal.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const {
  trackerToBasic,
  basicToWorkflow,
  workflowToBasic,
  joinTracker,
  issueToTask,
  taskToIssue,
} = require("../src/model");
const hapi = "http://127.0.0.1:8197/fhir/",
  origin = "http://127.0.0.1:18882";
const tag = crypto.randomUUID().slice(0, 8),
  id = "trial-" + tag,
  trId = "tracker-" + tag;
const created = [];
async function h(path, method = "GET", body) {
  const res = await fetch(hapi + path, {
    method,
    redirect: "error",
    headers: { "content-type": "application/fhir+json", prefer: "return=representation" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (method === "PUT" && res.status === 201) created.unshift(path);
  assert(res.ok, method + " " + path + " " + res.status);
  if (method !== "DELETE") return res.json();
}
async function run() {
  const wf = { ...basicToWorkflow(await h("Basic/workflow-basic")), id, key: id, name: "Rehearsal " + tag };
  const tracker = {
    id: trId,
    key: "T" + tag.toUpperCase(),
    name: "Trial " + tag,
    workflow: id,
    fieldSet: "fields-none",
    counter: 1,
  };
  const now = new Date().toISOString();
  const task = issueToTask(
    {
      id,
      key: tracker.key + "-1",
      tracker: trId,
      space: "cf-fhiri",
      summary: "Test workflow remapping",
      description: "",
      type: "task",
      status: "backlog",
      done: false,
      priority: "urgent",
      labels: [],
      fields: {},
      links: [],
      created: now,
      updated: now,
    },
    joinTracker(tracker, wf),
  );
  await h("Basic/" + id, "PUT", workflowToBasic(wf));
  await h("Basic/" + trId, "PUT", trackerToBasic(tracker));
  await h("Task/" + id, "PUT", task);
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const p = await b.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
    });
    p.setDefaultTimeout(12000);
    let change = true;
    await p.route("**/*", (r) => {
      const req = r.request();
      if (!req.url().startsWith(origin + "/")) return r.abort();
      if (change && req.url().endsWith("/$update-workflow")) {
        change = false;
        const params = req.postDataJSON();
        params.parameter[1].part.find((x) => x.name === "expected").valueInteger = 2;
        return r.continue({ postData: JSON.stringify(params) });
      }
      return r.continue();
    });
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    const button = (name) => p.getByRole("button", { name, exact: true });
    const open = () => p.goto(origin + "/issues/workflows/" + id);
    const fit = async () => assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await open();
    await p.getByLabel("Destination for backlog").selectOption("todo");
    await p.getByLabel("Name for todo").fill("Ready to review");
    await fit();
    await button("Actions and roles").click();
    await p.getByLabel("Role for start").selectOption("members");
    await fit();
    await button("Review changes").click();
    await fit();
    await button("Publish workflow").click();
    await p.locator(".wf-admin [role=alert]").waitFor();
    assert((await p.locator(".wf-admin [role=alert]").innerText()).includes("number of affected issues"));
    assert.equal((await h("Basic/" + id)).meta.versionId, "1");
    await button("Publish workflow").click();
    await p.getByText(/Version 2 ·/).waitFor();
    const v2 = basicToWorkflow(await h("Basic/" + id));
    assert(!v2.states.some((s) => s.code === "backlog"));
    assert.equal(v2.states.find((s) => s.code === "todo").name, "Ready to review");
    assert.equal(v2.transitions.find((t) => t.code === "start").who, "members");
    assert(!v2.transitions.some((t) => t.code === "plan"));
    assert.equal(taskToIssue(await h("Task/" + id)).status, "todo");
    await p.setViewportSize({ width: 1366, height: 850 });
    await button("Versions").click();
    await p.getByLabel("Definition to inspect").selectOption("1");
    await button("Review changes").click();
    await button("Publish workflow").click();
    await p.getByText(/Version 3 ·/).waitFor();
    const v3 = basicToWorkflow(await h("Basic/" + id));
    assert.deepEqual(v3.states, wf.states);
    assert.deepEqual(v3.transitions, wf.transitions);
    assert.equal(taskToIssue(await h("Task/" + id)).status, "todo");
    await p.goto(origin + "/issues/workflows/workflow-fhir-feedback");
    await p.getByText("Imported definition · Read only").waitFor();
    assert.equal(await button("Review changes").count(), 0);
    console.log("Passed stale count refusal, rename, role change, migration, version restore and read-only mirror");
  } finally {
    await b.close();
  }
}
run()
  .catch((e) => {
    console.error(e.message.slice(0, 360));
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const path of created) {
      const matches = await h("Provenance?target=" + path);
      for (const e of matches.entry ?? []) await h("Provenance/" + e.resource.id, "DELETE");
      await h(path, "DELETE");
    }
  });
