// Run on a fresh loopback routing fixture. This journey consumes version 1 of FHIR-2.
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const issue = "Task/work-fhir-2";
const scope = "issue:work-fhir-2";
const populate = "/$populate?transition=reassign-unit";

async function checkQueue(page, root) {
  await page.goto(root + "/t/FHIR");
  const row = page.locator('tr[data-key="FHIR-2"]');
  await row.waitFor();
  await row.getByRole("checkbox").check();
  const dialog = page.getByRole("dialog", { name: "Agent instructions" });
  async function preview(name) {
    await page.getByRole("button", { name, exact: true }).click();
    await dialog.getByText("Read the instructions").click();
    const access = dialog.getByLabel("Access");
    assert.equal(await access.inputValue(), "");
    assert.deepEqual(await access.locator("option").evaluateAll(opts => opts.map(o => o.value)), ["", "all-issues", "account"]);
    const text = await dialog.locator("pre").innerText();
    assert(!/Authorization:|POST |PATCH |Communication/.test(text));
    await access.selectOption("all-issues");
    const delegated = await dialog.locator("pre").innerText();
    assert(delegated.includes("Authorization: Bearer [token created when copied]"));
    assert(delegated.includes("GET " + root + "/fhir/Task?"));
    assert.equal(delegated.includes(issue + "/_history/1"), text.includes(issue + "/_history/1"));
    await dialog.getByRole("button", { name: "Close" }).click();
    return text;
  }
  assert((await preview("Agent for selection")).includes(issue + "/_history/1"));
  await row.getByRole("checkbox").uncheck();
  await page.getByRole("navigation", { name: "Tracker queues" }).getByText("No responsible group").click();
  await page.getByText("No open issues match this group filter").waitFor();
  const prompt = await preview("Agent");
  assert(prompt.includes("tracker = FHIR AND triage = true AND done = false"));
  const path = prompt.split("\n").find(line => line.startsWith("GET " + root + "/fhir/Task?"));
  assert(path && path.includes("space:missing=true") && path.includes("responsible-unit:missing=true"));
  const result = await fetch(path.slice(4), { redirect: "error" });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).total, 0);
}

async function copyGrant(page, root, requested) {
  await page.evaluate(() => { window.copied = ""; });
  await page.getByRole("button", { name: "Agent", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Agent instructions" });
  const select = dialog.getByRole("combobox");
  const options = await select.evaluate((el) => Array.from(el.options, (o) => o.value));
  assert.deepEqual(options, ["", scope, "all-issues", "account"]);
  await dialog.getByText("Read the instructions").click();
  const preview = await dialog.locator("pre").textContent();
  assert(preview.includes("GET " + root + "/fhir/" + issue));
  assert(!/Authorization:|PATCH|POST/.test(preview));

  await select.selectOption(requested);
  const created = page.waitForResponse(
    (r) => r.url() === root + "/auth/agent-tokens" && r.request().method() === "POST"
  );
  await dialog.getByRole("button", { name: "Create token & copy" }).click();
  const response = await created;
  assert.equal(response.status(), 201);
  assert.equal(response.request().postDataJSON().scope, requested);
  return response.json();
}

async function reassign(call, form, tag, prompt) {
  // Exercise the actual template copied by the dialog. Fill only the two slots
  // that require the current form. Keep complete responses out of diagnostics.
  const { parameter } = await form.json();
  const resource = (name) => parameter.find((p) => p.name === name).resource;
  const question = resource("questionnaire").item.find((i) => i.linkId === "responsible-unit");
  const destination = question.answerOption[0].valueReference.reference;
  assert.equal(destination, "Organization/oo");
  const template = /```json\n([\s\S]*?)\n```/.exec(prompt);
  assert(template, "Missing Parameters template");
  const params = JSON.parse(template[1]);
  const answer = params.parameter.find((p) => p.name === "questionnaireResponse").resource;
  assert.equal(answer.subject.reference, issue);
  answer.questionnaire = resource("response").questionnaire;
  answer.item[0].answer[0].valueReference.reference = destination;
  const body = JSON.stringify(params);
  const headers = { "content-type": "application/fhir+json", "if-match": tag };
  const validation = await call("/$validate-transition", { method: "POST", headers, body });
  assert.equal(validation.status, 200);
  assert.equal((await validation.json()).resourceType, "OperationOutcome");
  assert.equal((await call()).headers.get("etag"), tag);

  const key = crypto.randomUUID();
  const save = () => call("/$transition", {
    method: "POST", headers: { ...headers, "idempotency-key": key }, body,
  });
  const committed = await save();
  assert.equal(committed.status, 200);
  const result = await committed.json();
  assert.equal(result.meta.versionId, "2");
  const assignment = result.extension.find((e) => e.url.endsWith("/responsible-unit"));
  assert.equal(assignment.valueReference.reference, destination);
  const replay = await save();
  assert.equal(replay.status, 200);
  assert(isDeepStrictEqual(await replay.json(), result), "Retry returned a different result");
  assert(isDeepStrictEqual(await (await call()).json(), result), "Read-back differed from the receipt");
  assert.equal((await call(populate)).status, 403);
}

module.exports = async function (browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const url = root + "/fhir/" + issue;
  for (const [actor, width, expected] of [["sam", 390, 403], ["drew", 1366, 200]]) {
    const page = await browser.newPage({ viewport: { width, height: 840 } });
    page.setDefaultTimeout(8500);
    let errors = 0;
    page.on("pageerror", () => errors++);
    try {
      await page.route("**/*", (r) =>
        new URL(r.request().url()).origin === root ? r.continue() : r.abort()
      );
      await page.addInitScript((id) => {
        localStorage.setItem("stoke.person", id);
        // Capture the handoff in this tab without touching the system clipboard.
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: async (text) => { window.copied = text; } },
        });
      }, actor);
      await checkQueue(page, root);
      const options = page.waitForResponse((r) => r.url() === url + populate);
      await page.goto(root + "/browse/FHIR-2");
      assert.equal((await options).status(), expected);
      // Check both wider grants before moving the issue with the single-issue grant.
      for (const requested of ["all-issues", "account", scope]) {
        const grant = await copyGrant(page, root, requested);
        // Bearer requests use a separate client, with no browser identity or cookies.
        const call = (path = "", init = {}) => fetch(url + path, {
          ...init, redirect: "error", headers: { ...init.headers, authorization: "Bearer " + grant.token },
        });
        try {
          await page.waitForFunction(() => Boolean(window.copied));
          const prompt = await page.evaluate(() => window.copied);
          assert(prompt.includes("Authorization: Bearer " + grant.token));
          assert(!/Communication|Subscription|PATCH/.test(prompt));
          const current = await call();
          assert.equal(current.status, 200);
          const tag = current.headers.get("etag");
          assert.equal(tag, 'W/"1"');
          const form = await call(populate);
          assert.equal(form.status, expected);
          if (requested === scope && expected === 200) await reassign(call, form, tag, prompt);
        } finally {
          const revoked = await page.request.post(root + "/auth/agent-tokens/" + grant.id + "/revoke", {
            headers: { "x-stoke-acting-as": actor }, maxRedirects: 0,
          });
          assert(revoked.ok());
        }
        assert.equal((await call()).status, 401);
      }
      assert.equal(errors, 0);
    } finally {
      await page.close();
    }
  }
  console.log("Verified issue, all-issues and account handoffs, denied and allowed routing, preview, replay and revocation.");
};
