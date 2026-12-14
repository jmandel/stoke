// Public fixtures in docs/ballot-evidence.md. Read only, on the local proxy.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const rehearsal = process.argv.includes("--rehearsal");
const origin = rehearsal ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798";

// The same source edit exists in both imports. Only a preserving backfill
// writes a separate Task revision attributed to the mirror.
async function checkAttribution(page, request) {
  const target = "Task/jira-fhir-59719";
  const read = async (path) => {
    const result = await fetch(origin + "/fhir/" + path, { redirect: "error" });
    assert(result.ok, "Expected a readable local FHIR fixture");
    return result.json();
  };
  const snapshot = await read(target + "/_history/1");
  const author = snapshot.extension.find((x) => x.url.endsWith("/modified-by")).valueReference.reference;
  assert(/^Practitioner\/[\w.-]+$/.test(author));
  const person = await read(author);
  const versions = page.locator(".iq-notes > details > summary");
  const first = versions.filter({ hasText: "v1 · Imported snapshot" });
  await first.waitFor();
  assert((await first.locator("small").innerText()).startsWith(person.name[0].text + " · "));

  const history = await read("Provenance?target=" + target + "&_count=200");
  const events = history.entry.map((e) => e.resource);
  const edit = events.find((p) => p.activity?.coding?.some((c) => c.system === "https://jira.hl7.org/customfield" && c.code === "11000"));
  assert(edit?.agent[0].who.display);
  assert((await request.locator("small").innerText()).startsWith(edit.agent[0].who.display + " · Jira "));
  const backfill = events.find((p) => p.reason?.some((r) => r.text?.includes("Imported Scheduling and Request in-person from Jira")));
  const mirror = versions.filter({ hasText: "HL7 Jira mirror" });
  if (!backfill) {
    assert.equal(await mirror.count(), 0);
    return "fresh replay";
  }
  assert.equal(backfill.agent[0].who.display, "HL7 Jira mirror");
  const revision = backfill.target.find((t) => t.reference.startsWith(target + "/_history/"));
  assert(revision, "Backfill must name the updated Task revision");
  const version = revision.reference.split("/").at(-1);
  assert(Number(version) > 1);
  assert.equal(await mirror.filter({ hasText: "v" + version + " · " + backfill.reason[0].text.replace(/^scripts\/[\w.-]+:\s*/, "") }).count(), 1);
  return "preserving backfill";
}

(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      route.request().method() === "GET" && route.request().url().startsWith(origin + "/")
        ? route.continue()
        : route.abort(),
    );
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(origin + "/browse/FHIR-35153");
      await page.getByRole("button", { name: "History", exact: true }).click();
      const steps = page.locator(".iq-replay summary");
      await steps.first().waitFor();
      assert.equal(await steps.count(), 5);
      await steps.first().click();
      await page.locator("details.iq-replay[open] small").last().waitFor();
      const log = page.locator(".iq-ballot-log");
      await log.locator("summary").click();
      const keys = await log.locator("a").allTextContents();
      assert.equal(keys.length, 40);
      assert.equal(new Set(keys).size, 28);
      assert(await log.getByText("Removed", { exact: true }).count());
      await page.locator(".iq-notes input[type=search]").fill(keys[0]);
      assert.deepEqual(
        await log.locator("a").allTextContents(),
        keys.filter((key) => key === keys[0]),
      );
      assert(await log.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      if (rehearsal || process.argv.includes("--demo")) {
        await page.locator(".iq-notes input[type=search]").fill("Scheduling");
        const edits = page.locator(".iq-source-change").filter({hasText:"Scheduling"});
        assert.equal(await edits.count(), 2);
        await page.goto(origin + "/browse/FHIR-59719");
        await page.getByRole("button", { name: "History", exact: true }).click();
        const request = page.locator(".iq-source-change").filter({hasText:"Request in-person"});
        await request.waitFor();
        assert(await request.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        const mode = await checkAttribution(page, request);
        console.log(width, mode, "meeting edits, history search and field import attribution passed");
      }
      console.log(width, "5 steps, 40 link events, 28 keys, history filter passed");
    }
    await page.goto(origin + "/browse/FHIR-16826?tab=history");
    await page.locator(".iq-replay summary").filter({hasText:"Reopen"}).waitFor();
    const comment = page.locator(".iq-history-comment summary").filter({hasText:"22-0-1"});
    await comment.waitFor();
    await page.locator(".iq-notes input[type=search]").fill("22-0-1");
    await comment.click();
    await page.getByRole("link",{name:"Open in discussion"}).first().click();
    await page.locator(".iq-emphasis").waitFor();
    await page.goto(origin + "/browse/FHIR-26198");
    await page.getByRole("button", { name: "History", exact: true }).click();
    await page.locator(".iq-replay summary").first().waitFor();
    assert.equal(await page.locator(".iq-replay summary strong").count(), 2);
    assert.match(await page.locator(".iq-source-change").innerText(), /Triaged → Applied/);
    await page.goto(origin + "/browse/FHIR-25281");
    await page.getByRole("button", { name: "History", exact: true }).click();
    assert.match(await page.locator(".iq-source-change").innerText(), /To Do → Submitted/);
    console.log("Original Jira changes preserved, including a retired state and a reconstructed path");
  } finally {
    await browser.close();
  }
})();
