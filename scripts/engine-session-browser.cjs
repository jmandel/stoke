const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  const p = await (await browser.newContext()).newPage();
  p.setDefaultTimeout(8000);
  p.on("pageerror", (e) => console.log(e.message));
  p.on("response", async (r) => {
    if (r.status() >= 400 && r.url().includes("Questionnaire"))
      console.log(r.status(), (await r.text()).slice(0, 180));
  });
  try {
    await p.addInitScript(() => localStorage.setItem("stoke.person", "drew"));
    const setup = root + "/pages/cf-498537691?setupConnectathon=45&zone=America%2FNew_York&eventTitle=Demo+45";
    await p.goto(setup);
    const create = p.getByRole("button", { name: "Create event", exact: true });
    await create.waitFor();
    const request = p.waitForResponse((r) => r.url().endsWith("/ct-parent/$start-connectathon"));
    await create.click();
    const created = await request;
    assert.equal(created.status(), 201, (await created.text()).slice(0, 500));
    const event = await created.json();
    assert.equal(event.title, "Demo 45");
    const repeat = (headers, data = created.request().postData()) =>
      p.request.post(created.url(), { headers: { "content-type": "application/fhir+json", ...headers }, data });
    const signed = { "x-stoke-acting-as": "drew" };
    assert.equal((await repeat({})).status(), 401);
    assert.equal((await repeat(signed)).status(), 409);
    assert.equal(
      (await repeat(signed, created.request().postData().replace("America/New_York", "Oops"))).status(),
      422,
    );
    await p.getByRole("link", { name: "Propose a track" }).click();
    await p.getByPlaceholder("Give the page a name").fill("Fresh track");
    await p.getByRole("button", { name: "Create draft" }).click();
    await p.locator(".sf-prose .cm-content").first().click();
    await p.keyboard.type("Demo exchange");
    await p.getByRole("button", { name: "Review changes" }).click();
    await p.getByRole("button", { name: "Publish", exact: true }).click();
    await p.locator(".structured-document").waitFor();
    const freshId = new URL(p.url()).pathname.split("/").at(-1);
    await p.getByRole("button", { name: "Sign up", exact: true }).click();
    const signup = p.locator(".ct-form");
    await signup.getByLabel("Organization", { exact: true }).fill("Example Health");
    await signup.getByLabel("System / product name", { exact: true }).fill("Demo Exchange Client");
    const registration = p.waitForResponse(
      (r) => r.request().method() === "POST" && r.url() === root + "/fhir/QuestionnaireResponse",
    );
    await signup.getByRole("button", { name: "Save sign-up" }).click();
    const registered = await registration;
    assert.equal(registered.status(), 201, (await registered.text()).slice(0, 250));
    const record = await registered.json();
    assert.equal(record.subject.reference, "Composition/" + freshId);
    assert.equal(record.author.reference, "Practitioner/drew");
    assert.equal(record.status, "completed");
    const participant = p.locator(".ct-person").filter({ hasText: "Demo Exchange Client" });
    await participant.getByText(/Example Health/).waitFor();
    await p.reload();
    await p
      .locator(".ct-navigation")
      .getByRole("link", { name: /Participants.*1/ })
      .waitFor();
    await p.getByText("1 participant · 1 system", { exact: true }).waitFor();
    await participant.getByRole("button", { name: "Edit sign-up" }).waitFor();
    console.log(
      "System sign-up on a newly published track persisted with the participant and product after reload",
    );
    await p
      .locator(".ct-navigation")
      .getByRole("link", { name: /Sessions/ })
      .click();
    await p.getByText("Propose a session", { exact: true }).first().click();
    assert(await p.getByRole("checkbox", { name: "Fresh track" }).isChecked());
    assert.equal(await p.getByRole("checkbox", { name: "First" }).count(), 0);
    await p.getByLabel("Session title", { exact: true }).fill("Unscheduled session");
    await p.getByLabel("Speakers", { exact: true }).fill("Demo");
    const saved = p.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith("/QuestionnaireResponse"),
    );
    await p.getByRole("button", { name: "Propose session", exact: true }).click();
    const qr = await saved;
    assert.equal(qr.status(), 201, (await qr.text()).slice(0, 500));
    await p.goto(root + "/pages/" + event.id);
    await p.locator(".ct-explore").waitFor();
    assert.equal(await p.locator(".ct-directory,.ct-agenda").count(), 0);
    await p
      .locator(".ct-navigation")
      .getByRole("link", { name: /Schedule/ })
      .click();
    await p.getByRole("link", { name: "Unscheduled session", exact: true }).waitFor();
    await p
      .locator(".ct-navigation")
      .getByRole("link", { name: /Tracks/ })
      .click();
    await p
      .locator(".ct-directory")
      .getByRole("link", { name: /Fresh track/ })
      .waitFor();
    assert.equal(await p.getByText("View collection", { exact: true }).count(), 0);
    await p.locator(".ct-tools summary").click();
    await p.getByRole("link", { name: "Manage proposals" }).click();
    await p.getByRole("button", { name: "Close now" }).waitFor();
    const schedule = event.extension.find((e) => e.url.endsWith("/session-schedule")).valueReference.reference;
    const url = root + "/fhir/" + schedule;
    const basic = await (await p.request.get(url)).json();
    basic.extension = basic.extension.filter((e) => !e.url.endsWith("/session-directory"));
    basic.extension.find((e) => e.url.endsWith("/collection-status")).valueCode = "closed";
    const close = await p.request.put(url, {
      headers: { ...signed, "if-match": 'W/"1"', "content-type": "application/fhir+json" },
      data: basic,
    });
    assert.equal(close.status(), 200, (await close.text()).slice(0, 500));
    await p.goto(root + "/pages/" + event.id + "?sessions=1");
    await p.getByText("Proposals closed").waitFor();
    await p.getByRole("link", { name: "Unscheduled session" }).waitFor();
    console.log(
      "Fresh event, duplicate protection, new track, isolated session picker, undated proposal and closed schedule passed",
    );
    await p.goto(root + "/pages/test-track?sessions=1");
    await p.getByText("Propose a session", { exact: true }).first().click();
    await p.getByLabel("Session title", { exact: true }).fill("Joint testing");
    await p.getByLabel("Speakers", { exact: true }).fill("Demo");
    assert(await p.getByRole("checkbox", { name: "First" }).isChecked());
    await p.getByRole("checkbox", { name: "Second" }).check();
    await p.getByLabel("Date", { exact: true }).fill("2027-01-12");
    await p.getByLabel("Start time", { exact: true }).fill("11:00");
    await p.getByLabel("End time", { exact: true }).fill("10:00");
    const submit = p.getByRole("button", { name: "Propose session", exact: true });
    await submit.click();
    await p.getByText("Choose an end time after the start.").waitFor();
    await p.getByLabel("End time", { exact: true }).fill("12:00");
    const posted = p.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith("/QuestionnaireResponse"),
    );
    await submit.click();
    const result = await posted;
    assert.equal(result.status(), 201, (await result.text()).slice(0, 250));
    const resource = await result.json();
    assert.equal(resource.item.find((i) => i.linkId === "tracks").answer.length, 2);
    for (const page of ["test-track", "other-track", "cf-498537691"]) {
      await p.goto(root + "/pages/" + page + "?sessions=1");
      const session = p.getByRole("link", { name: "Joint testing" });
      await session.waitFor();
      assert((await session.getAttribute("href")).includes(resource.id));
      await p.getByRole("link", { name: "Edit", exact: true }).last().waitFor();
    }
    await p
      .locator(".ct-navigation")
      .getByRole("link", { name: /Tracks/ })
      .click();
    const button = (name) => p.getByRole("button", { name, exact: true });
    await p.getByRole("link", { name: "Propose a track" }).click();
    await p.getByPlaceholder("Give the page a name").fill("New project track");
    await button("Create draft").click();
    const field = p.locator(".sf-prose .cm-content").first();
    await field.click();
    await p.keyboard.type("Testing");
    const publish = async () => {
      await button("Review changes").click();
      await button("Publish").click();
      await p.locator(".structured-document").waitFor();
    };
    await publish();
    const trackUrl = p.url();
    const action = p.getByText("Propose a session", { exact: true }).first();
    await action.click();
    const fresh = p.getByRole("checkbox", { name: "New project track" });
    await fresh.waitFor();
    assert(await fresh.isChecked());
    const staleUrl = p.url();
    const stale = await p.context().newPage();
    await stale.goto(staleUrl);
    await stale.getByLabel("Session title", { exact: true }).fill("Stale proposal");
    await stale.getByLabel("Speakers", { exact: true }).fill("Demo");
    assert(await stale.getByRole("checkbox", { name: "New project track" }).isChecked());
    await p.goto(trackUrl + "/edit");
    await button("Markdown").click();
    const props = p.locator(".sf-prose .cm-content").filter({ hasText: "Track status" }).first();
    await props.click();
    await p.keyboard.press("Control+a");
    await p.keyboard.type("- Track status: Cancelled");
    await publish();
    await p.getByText("Track cancelled", { exact: true }).first().waitFor();
    assert.equal(await action.count(), 0);
    const rejected = stale.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith("/QuestionnaireResponse"),
    );
    await stale.getByRole("button", { name: "Propose session", exact: true }).click();
    const denied = await rejected;
    assert.equal(denied.status(), 422, await denied.text());
    assert.match(await denied.text(), /Select available tracks/);
    assert.equal(await stale.getByLabel("Session title", { exact: true }).inputValue(), "Stale proposal");
    await stale.close();
    await p.goto(staleUrl);
    await p.getByRole("checkbox", { name: "First" }).waitFor();
    assert.equal(await fresh.count(), 0);
    await p.goto(root + "/pages/cf-498537691");
    await p
      .locator(".ct-navigation")
      .getByRole("link", { name: /Tracks/ })
      .click();
    await p.getByText("Cancelled · New project track").waitFor();
    console.log(
      "New track automatically available for sessions, cancellation preserved in directory and removed from choices",
    );
    console.log(
      "Track preselection, time validation and one saved proposal on two tracks and one event passed",
    );
  } catch (e) {
    console.log((await p.locator("body").innerText()).slice(-1200));
    throw e;
  } finally {
    await browser.close();
  }
})();
