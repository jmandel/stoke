const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const origin = process.argv.includes("--rehearsal") ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798";
const actor = "u-you",
  tag = "Disposable scope " + randomUUID();
async function api(method, path, body, expected = [200, 201, 204], version) {
  const res = await fetch(origin + "/fhir/" + path, {
    method,
    redirect: "error",
    headers: {
      accept: "application/fhir+json",
      "content-type": "application/fhir+json",
      "x-stoke-acting-as": actor,
      ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  assert(
    expected.includes(res.status),
    method + " " + path + " returned " + res.status + " " + JSON.stringify(data?.issue?.[0] || {}).slice(0, 300),
  );
  return data;
}
const key = (t) => t.identifier[0].value;
const get = (path) => api("GET", path);
let parent;
async function requests() {
  const b = await get("Task?part-of=Task/" + parent.id + "&_count=30");
  return (b.entry || []).map((e) => e.resource);
}
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const p = await get("Task/$populate?tracker=PSS&space=FHIRI&issueType=project-scope-statement");
    const qr = p.parameter.find((x) => x.name === "response").resource;
    qr.item.push(
      { linkId: "summary", answer: [{ valueString: tag }] },
      { linkId: "description", answer: [{ valueString: "Original scope text" }] },
    );
    parent = await api("POST", "Task/$create", {
      tracker: "PSS",
      space: "FHIRI",
      issueType: "project-scope-statement",
      questionnaireResponse: qr,
    });
    assert.equal(parent.description, tag);
    const scope = "Task/" + parent.id + "/_history/" + parent.meta.versionId;
    const input = {
      reviewScope: scope,
      reviewRound: "urn:uuid:" + randomUUID(),
      reviewQuestion: "Check the original scope.",
      reviewDue: "2028-02-29",
      reviewGroup: [{ reference: "Group/cf-fhiri" }, { reference: "Group/cf-fmg" }],
    };
    await api("POST", "Task/$create", { ...input, reviewGroup: [input.reviewGroup[0], input.reviewGroup[0]] }, [422]);
    await api(
      "POST",
      "Task/$create",
      { ...input, reviewGroup: [input.reviewGroup[0], { reference: "Group/no-such-group" }] },
      [422],
    );
    assert.equal((await requests()).length, 0);
    const first = await api("POST", "Task/$create", input);
    assert.equal(first.entry.length, 4);
    const tasks = await requests();
    assert.equal(tasks.length, 2);
    console.log("Created two linked requests");
    for (const t of tasks) {
      assert.equal(t.restriction?.period?.end, "2028-02-29");
      assert(t.input.some((i) => i.valueUri === scope));
      assert.equal(t.input.filter((i) => i.valueReference).length, 2);
      assert.equal((await get("QuestionnaireResponse?subject=Task/" + t.id)).entry.length, 1);
    }
    await api("POST", "Task/$create", { ...input, reviewGroup: input.reviewGroup.slice().reverse() }, [409]);
    assert.equal((await requests()).length, 2);
    const task = tasks[0];
    await api("PUT", "Task/" + task.id, { ...task, input: [] }, [409], task.meta.versionId);
    const revised = await api(
      "PUT",
      "Task/" + parent.id,
      { ...parent, note: [{ text: "Revised scope text" }] },
      [200],
      parent.meta.versionId,
    );
    await api("POST", "Task/$create", { ...input, reviewRound: "urn:uuid:" + randomUUID() }, [409]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    await page.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await page.addInitScript((user) => localStorage.setItem("stoke.person", user), actor);
    page.on("pageerror", (e) => console.log("browser error", e.message.slice(0, 160)));
    page.setDefaultTimeout(16000);
    const button = (name, root = page) => root.getByRole("button", { name, exact: true });
    await page.goto(origin + "/inbox?view=requests&scope=groups");
    const requestRow = (root, t) => root.locator('.request-row[href="/browse/' + key(t) + '"]');
    await requestRow(page, task).waitFor();
    await page.getByLabel("Receiving group").selectOption("unknown");
    await requestRow(page, task).waitFor({ state: "detached" });
    assert.ok((await page.locator(".request-row").count()) > 0);
    await page.getByLabel("Receiving group").selectOption("cf-fhiri");
    await page.locator(".request-row").filter({ hasText: "FHIR Infrastructure" }).first().waitFor();
    await page.getByLabel("Receiving group").selectOption("");
    const sent = await browser.newPage();
    await sent.addInitScript((user) => localStorage.setItem("stoke.person", user), actor);
    await sent.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await sent.goto(origin + "/inbox?view=requests&scope=sent");
    sent.setDefaultTimeout(10000);
    await requestRow(sent, task).getByText("Due 2028-02-29").waitFor();
    await requestRow(page, task).click();
    await button("View scope · Version " + parent.meta.versionId).click();
    await page.getByText("Original scope text", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await button("Agree", page.locator(".iq-choices")).click();
    await button("Agree", page.locator("dialog")).click();
    await page.locator("dialog").waitFor({ state: "hidden" });
    await requestRow(sent, task).waitFor({ state: "detached" });
    await requestRow(sent, tasks[1]).waitFor();
    await sent.getByLabel("Include completed").check();
    await requestRow(sent, task).getByText("Agreed", { exact: true }).waitFor();
    console.log("Independent response recorded and live queue updated");
    await page.goto(origin + "/browse/" + key(parent));
    await page.getByText("1 of 2 complete", { exact: true }).waitFor();
    await page.getByText("1 awaiting response", { exact: true }).waitFor();
    await button("Reuse roster").click();
    await page.getByText("2 selected", { exact: true }).waitFor();
    await button("Check scope · Version " + revised.meta.versionId).waitFor();
    const deadline = page.getByLabel("Due date (optional)");
    assert.equal(await deadline.inputValue(), "");
    await deadline.fill("2029-02-28");
    await button("Send requests").click();
    await page.getByText("Round 2 · Version " + revised.meta.versionId, { exact: true }).waitFor();
    await page.getByText("0 of 2 complete", { exact: true }).waitFor();
    const all = await requests();
    assert.equal(all.length, 4);
    const newer = all.filter((r) => r.restriction?.period?.end === "2029-02-28");
    assert.equal(newer.length, 2);
    await requestRow(sent, newer[0]).waitFor();
    await sent.setViewportSize({ width: 320, height: 760 });
    assert(await sent.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 390, height: 760 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    console.log("Two rounds preserved across revision, retry rejected and stale scope rejected");
  } finally {
    await browser.close();
    if (parent?.description === tag) {
      const children = await requests();
      for (const task of children) {
        assert(
          task.partOf?.[0]?.reference === "Task/" + parent.id && task.requester.reference === "Practitioner/" + actor,
        );
        await api("DELETE", "Task/" + task.id);
      }
      await api("DELETE", "Task/" + parent.id);
      console.log("Removed disposable scope and its requests");
    }
  }
})().catch((e) => {
  console.error(e.message.slice(0, 380), e.stack?.split("\n").slice(-3));
  process.exitCode = 1;
});
