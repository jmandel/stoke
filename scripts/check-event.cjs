// Full Connectathon path. Never edit an imported track.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:18879";
const title = "Track rehearsal " + crypto.randomUUID().slice(0, 8);
const event = origin + "/pages/cf-498537691";
const headers = { "x-stoke-acting-as": "u-you", accept: "application/fhir+json" };
async function remove(path) {
  const url = origin + "/fhir/" + path;
  const r = await fetch(url, { headers, redirect: "error" });
  if ([404, 410].includes(r.status)) return;
  assert(r.ok);
  const resource = await r.json();
  const d = await fetch(url, {
    method: "DELETE",
    headers: { ...headers, "if-match": 'W/"' + resource.meta.versionId + '"' },
    redirect: "error",
  });
  assert(d.ok, "cleanup " + path.split("/")[0] + " " + d.status);
}
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  const p = await b.newPage();
  p.setDefaultTimeout(15000);
  await p.route("**/*", (r) => (new URL(r.request().url()).origin === origin ? r.continue() : r.abort()));
  await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
  const button = (name) => p.getByRole("button", { name, exact: true });
  let id;
  const responses = new Set();
  async function publish() {
    await button("Review changes").click();
    await button("Publish").click();
    await p.waitForURL(origin + "/p/*/" + id);
    await p.locator(".ct-panel").waitFor();
  }
  try {
    await p.goto(event);
    await p.locator(".ct-navigation").getByRole("link",{name:/Tracks/}).click();
    await p.getByText("Propose a track", { exact: true }).click();
    await p.getByPlaceholder("Give the page a name").fill(title);
    await button("Create draft").click();
    await p.waitForURL(/\/p\/[^/]+\/[a-f0-9-]{36}\/edit/);
    id = new URL(p.url()).pathname.split("/")[3];
    await publish();
    console.log("Track published from event template");
    for (const system of ["A", "B"]) {
      await button(system === "A" ? "Sign up" : "Add another system").click();
      await p
        .getByLabel(/Organization/)
        .first()
        .fill(title);
      await p.getByLabel(/System \/ product name/).fill(title + " " + system);
      const response = p.waitForResponse(
        (r) => r.url() === origin + "/fhir/QuestionnaireResponse" && r.request().method() === "POST",
      );
      await button("Save sign-up").click();
      const r = await response;
      assert(r.ok(), "Sign-up HTTP " + r.status());
      const qr = await r.json();
      assert.equal(qr.subject.reference, "Composition/" + id);
      responses.add(qr.id);
      assert.equal(qr.author.reference, "Practitioner/u-you");
      await p
        .locator(".ct-panel")
        .getByText(title + " " + system, { exact: true })
        .first()
        .waitFor();
    }
    assert.equal(responses.size, 2);
    console.log("Two separate systems for one person");
    await p.locator(".ct-navigation").getByRole("link",{name:"Overview"}).click();
    await p.getByRole("button", { name: /^(Add|Edit) kickoff$/ }).click();
    await p.locator(".ct-kick input[type=date]").fill("2026-05-12");
    await p.getByLabel("Time and zone").fill("11:00 UTC");
    await button("Save to draft and review").click();
    await p.waitForURL(origin + "/p/*/" + id + "/edit");
    await button("Markdown").click();
    await p.locator(".cm-content").first().click();
    await p.keyboard.press("Control+End");
    await p.keyboard.insertText("\n\nReport from " + title);
    await p.locator(".folio-saved[data-coedit=saved]").waitFor();
    await publish();
    await p
      .getByText("Report from " + title, { exact: true })
      .first()
      .waitFor();
    await p.locator(".ct-time").filter({ hasText: "11:00 UTC" }).waitFor();
    await p.locator(".ct-navigation").getByRole("link", { name: /Participants.*1/ }).waitFor();
    await p.setViewportSize({ width: 390, height: 844 });
    await p.goto(event);
    await p.locator(".ct-navigation").getByRole("link",{name:/Tracks/}).click();
    await p.getByLabel("Find a track").fill(title);
    await p.locator(".ct-line").filter({ hasText: title }).click();
    await p.locator(".ct-navigation").getByRole("link", { name: /Participants.*1/ }).click();
    await p.getByText("1 participant · 2 systems", { exact: true }).waitFor();
    for (const system of ["A", "B"])
      await p
        .locator(".ct-panel")
        .getByText(title + " " + system, { exact: true })
        .first()
        .waitFor();
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    console.log("Mobile discovery, corrected kickoff, report and sign-ups verified");
  } finally {
    await b.close();
    for (const qr of responses) await remove("QuestionnaireResponse/" + qr);
    if (id) for (const suffix of ["-draft", ""]) await remove("Composition/" + id + suffix);
  }
})();
