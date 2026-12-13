// Create minutes only on the disposable rehearsal instance.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
const series = "Attendance check " + crypto.randomUUID();
const button = (p, name) => p.getByRole("button", { name, exact: true });
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const p = await browser.newPage({
      hasTouch: true,
      isMobile: true,
      colorScheme: "dark",
      viewport: { width: 390, height: 840 },
    });
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    p.setDefaultTimeout(10000);
    await p.goto(origin + "/pages/new?space=FMG&minutes&series=" + encodeURIComponent(series) + "&day=2028-01-10");
    const roll = p.getByTitle("Edit Attendance", { exact: true });
    await button(p, "Create draft").tap();
    await roll.tap();
    const dialog = p.getByRole("dialog");
    const add = async (name, role) => {
      await dialog.getByLabel("Participant name").fill(name);
      await dialog.getByLabel("Participant role").selectOption(role);
      await button(dialog, "Add participant").tap();
    };
    assert.equal(await dialog.getByLabel("Participant role").inputValue(), "guest");
    await dialog.getByLabel("Participant name").fill("Pending name");
    await button(dialog, "Update").tap();
    await dialog.getByRole("alert").waitFor();
    await add("Test chair", "chair");
    assert.equal(await dialog.getByLabel("Participant role").inputValue(), "guest");
    await add("Test member", "member");
    await add("Visitor", "guest");
    await button(dialog, "Present · Test chair").tap();
    await dialog.getByLabel("Attendance · Test member").selectOption("regrets");
    await dialog.getByLabel("Attendance · Visitor").selectOption("partial");
    await button(dialog, "Details · Visitor").tap();
    await dialog.getByLabel("Time or notes").fill("Left early");
    await button(dialog, "Details · Visitor").tap();
    await dialog.locator("summary").tap();
    await dialog.getByLabel("Rule for this meeting series").fill("Chair + 4");
    await dialog.getByLabel("Recorded quorum").selectOption("unmet");
    await dialog.locator("summary").tap();
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await button(dialog, "Update").tap();
    await roll.getByText("Present 1 · Partial 1 · Regrets 1", { exact: true }).waitFor();
    await button(p, "Review changes").tap();
    await button(p, "Publish").tap();
    const read = p.locator(".roll-read");
    await read.getByText("Left early").waitFor();
    await p.reload();
    await read.getByText("Quorum · Not met").waitFor();
    for (const width of [320, 390, 768, 1366]) {
      await p.setViewportSize({ width, height: 840 });
      assert(
        await read.evaluate(
          (el) => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    const next = p.getByRole("link", { name: "Create next week’s minutes" });

    await next.click();
    await button(p, "Create draft").tap();
    await roll.getByText("Unmarked 2", { exact: true }).waitFor();
    await roll.tap();
    await dialog.getByText("Quorum · Not recorded", { exact: true }).waitFor();
    await dialog.locator("summary").click();
    assert.equal(await dialog.getByLabel("Rule for this meeting series").inputValue(), "Chair + 4");
    assert.equal(await dialog.getByLabel("Attendance · Test chair").inputValue(), "unmarked");
    assert.equal(await dialog.getByLabel("Attendance · Visitor").count(), 0);
    // Both editors start from the same revision. Applying an older open
    // dialog must not erase the other editor's attendance marks.
    const second = await browser.newPage({ viewport: { width: 1366, height: 830 } });
    second.setDefaultTimeout(12000);
    await second.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await second.addInitScript(() => localStorage.setItem("stoke.person", "u-importer"));
    await second.goto(p.url());
    const secondRoll = second.getByTitle("Edit Attendance", { exact: true });
    await secondRoll.click();
    await button(second, "Present · Test chair").click();
    await button(second, "Update").click();
    await roll.getByText("Present 1 · Unmarked 1", { exact: true }).waitFor({ state: "attached" });
    await dialog.getByLabel("Attendance · Test member").selectOption("absent");
    await button(dialog, "Update").tap();
    await dialog
      .getByRole("alert")
      .filter({ hasText: /roster changed/ })
      .waitFor();
    await button(dialog, "Cancel").tap();
    await roll.tap();
    assert.equal(await dialog.getByLabel("Attendance · Test chair").inputValue(), "present");
    console.log("Concurrent roll change protected");
    await second.goto(origin + "/pages/new?space=FMG");
    await second.getByPlaceholder("Give the page a name").fill(series + " notes");
    await button(second, "Create draft").click();
    await second.locator(".folio-insert").click();
    await button(second, "Attendance").click();
    const insert = second.getByRole("dialog");
    await insert.getByLabel("Participant name").fill("Another attendee");
    await button(insert, "Add participant").click();
    await button(insert, "Insert").click();
    await secondRoll.getByText("Unmarked 1", { exact: true }).waitFor();
    await button(second, "Preview").click();
    await second.locator(".roll-read").getByText("Another attendee").waitFor();
    console.log("Insert and preview on a standalone page passed");
    console.log("Mobile roll call, partial attendance, publish, reload, four widths, next-week roster reset passed");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
