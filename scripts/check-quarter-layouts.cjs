// Rehearse layout reuse from historical BRR and FHIR-I attendance forms.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:18879";
async function get(path) {
  const r = await fetch(origin + "/fhir/" + path, { redirect: "error" });
  assert(r.ok, r.status + " " + path);
  return r.json();
}
async function run(browser, space, width, page, date, size) {
  const archived = await get("Questionnaire/cf-quarters-" + page);
  assert.equal(archived.status, "retired");
  assert.equal(archived.item.length, size);
  assert.equal(archived.useContext[0].valueReference.reference, "Group/cf-" + space.toLowerCase());
  const p = await browser.newPage({
    viewport: { width, height: 840 },
    hasTouch: width < 500,
    colorScheme: width < 500 ? "dark" : "light",
  });
  p.setDefaultTimeout(12000);
  await p.route("**/*", (r) =>
    r
      .request()
      .url()
      .startsWith(origin + "/")
      ? r.continue()
      : r.abort(),
  );
  await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
  const name = "Quarter layout check " + randomUUID().slice(0, 8);
  const button = (name, where = p) => where.getByRole("button", { name, exact: true });
  await p.goto(origin + "/pages/new?space=" + space + "&minutes&day=" + date + "&series=" + encodeURIComponent(name));
  await button("Create draft").click();
  await p.locator(".folio-insert").click();
  const dialog = p.getByRole("dialog");
  await button("Attendance", dialog).click();
  await button("Working group meeting").click();
  await dialog.getByLabel("Meeting name").fill(name);
  await dialog.getByRole("combobox", { name: "Quarter layout", exact: true }).selectOption(page);
  assert.equal(await dialog.getByLabel("First day").inputValue(), "");
  assert.equal(await dialog.locator(".wgm-options button[aria-pressed=true]").count(), size);
  await dialog.getByLabel("First day").fill("2028-01-10");
  await dialog.getByRole("alert").filter({ hasText: "match the imported weekdays" }).waitFor();
  assert.equal(await dialog.locator("input[name=session]").count(), 0);
  await dialog.getByLabel("First day").fill(date);
  const selected = dialog.locator("input[name=session]");
  assert.equal(await selected.count(), size);
  const slots = await selected.evaluateAll((nodes) => nodes.map((n) => n.value));
  const weekday = (id) =>
    ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(id.slice(0, 10)).getUTCDay()] + id.slice(10);
  assert.deepEqual(
    slots.map(weekday),
    archived.item.map((i) => i.linkId),
  );
  assert(
    await dialog.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth + 1 &&
        Array.from(el.querySelectorAll(".wgm-options button")).every(
          (b) => b.getBoundingClientRect().right <= el.getBoundingClientRect().right,
        ),
    ),
  );
  const last = dialog.locator(".wgm-options button[aria-pressed=true]").last();
  await last.click();
  await dialog.getByLabel("Show on this page").selectOption(slots[0]);
  await button("Insert", dialog).click();
  await p.locator(".wgm-panel").getByText("Live attendance").waitFor();
  await button("Review changes").click();
  await button("Publish").click();
  await p.waitForURL((url) => /^\/p\/[^/]+\/minutes-[^/]+$/.test(url.pathname));
  await p.reload();
  const link = p.getByText("View or update attendance →");
  await link.waitFor();
  const href = new URL(await link.getAttribute("href"), origin);
  assert.equal(href.searchParams.get("session"), slots[0]);
  const schedule = await get("Questionnaire/" + href.pathname.split("/").pop());
  assert.equal(schedule.status, "active");
  assert.deepEqual(
    schedule.item.map((i) => i.linkId),
    slots.slice(0, -1),
  );
  assert.equal(
    (await get("QuestionnaireResponse?questionnaire=" + encodeURIComponent(schedule.url) + "&_summary=count")).total,
    0,
  );
  await link.click();
  await p.locator(".wgm-entry[data-focus=true] select").waitFor();
  assert.equal(await p.locator(".wgm-entry[data-focus=true] select").inputValue(), "unmarked");
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log(space, width, size, "choices and", size - 1, "selected sessions, no attendance inferred");
  await p.close();
}
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    await run(b, "BRR", 1366, "76159090", "2028-01-11", 13);
    await run(b, "FHIRI", 320, "97480239", "2028-01-09", 35);
    await run(b, "CDS", 390, "91991202", "2028-01-09", 35);
  } finally {
    await b.close();
  }
})();
