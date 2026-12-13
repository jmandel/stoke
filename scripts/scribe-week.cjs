// Run via check-coedit.cjs --rehearsal --week. Use original public minutes as
// a read-only fixture. Never include the imported text in test reports.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const minutes = (resource) =>
  execFileSync(
    "bun",
    [
      "-e",
      'import {compositionToPage,sectionsToMarkdown} from "./src/wiki/model";process.stdout.write(sectionsToMarkdown(compositionToPage(JSON.parse(await Bun.stdin.text())).sections))',
    ],
    { input: JSON.stringify(resource), encoding: "utf8" }
  ).trim();

exports.source = async (api) => {
  const text = minutes(await api("Composition/cf-40738060"));
  for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]) assert(text.includes(day));
  console.log(
    "Imported week:",
    text.length,
    "characters,",
    text.match(/\bQ[1-4]\b/gi)?.length,
    "quarter references"
  );
  return text;
};

exports.run = async ({ api, open, source, origin, id, ref, url, owner, canvas, type, waitText }) => {
  const errors = [];
  const third = (await api("Practitioner?_count=10&_elements=id")).entry
    .map((e) => e.resource.id)
    .find((who) => who !== owner && who !== "u-importer");
  assert(third);
  const [a, b, c] = await Promise.all([owner, "u-importer", third].map(open));
  const peers = [a, b, c];
  for (const p of peers) {
    p.setDefaultTimeout(10000);
    p.on("pageerror", (e) => errors.push(e.name));
  }
  const click = (p, name) => p.getByRole("button", { name, exact: true }).click();
  const grid = (p) => p.locator(".wr-grid").first();
  const cell = (p, r, col) => grid(p).getByLabel("Row " + r + ", column " + col, { exact: true });
  // Saving status is deliberately throttled. Confirm the actual checkpoint before disconnecting.
  const saved = async (marker) => {
    const until = Date.now() + 35000;
    do {
      await new Promise((r) => setTimeout(r, 500));
      if (JSON.stringify((await api(ref + "-draft")).section).includes(marker)) return;
    } while (Date.now() < until);
    assert.fail("Missing draft edit: " + marker);
  };
  await a.getByText("3 editing", { exact: true }).waitFor();
  await a.locator('.folio-people [data-state="editing"] .avatar').nth(1).waitFor();
  await type(b, "Control+Home", "Opening ");
  await waitText(a, "Opening");
  await a.locator(".cm-ySelectionInfo").filter({ hasText: "Import Bot" }).waitFor();
  console.log("Three editors present, labeled peer cursor visible.");
  await canvas(a).focus();
  await a.keyboard.press("Control+Home");
  await canvas(a).evaluate((el) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Quarter\tEvidence\tFollow-up\nQ1\tIssue record\tReview");
    clipboardData.setData(
      "text/html",
      '<table><tr><th>Quarter</th><th>Evidence</th><th>Follow-up</th></tr><tr><td>Q1</td><td><a href="/browse/FHIR-60100">Issue record</a></td><td><input type="checkbox">Review</td></tr></table>'
    );
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  for (const p of peers) {
    await cell(p, 1, 1).waitFor();
    assert.equal(await cell(p, 1, 1).inputValue(), "Quarter");
  }
  await cell(a, 2, 1).press("Enter");
  assert(
    await cell(a, 3, 1).evaluate((el) => el === document.activeElement),
    "Enter must focus the newly inserted row"
  );
  await a.keyboard.insertText("Q2");
  assert.equal(await cell(a, 2, 2).inputValue(), "[Issue record](/browse/FHIR-60100)");
  await grid(b).getByRole("checkbox", { name: "Review" }).check();
  await cell(b, 3, 3).fill("Check implementation");
  await cell(a, 1, 3).focus();
  await grid(a).locator('[data-op="addColumn"]').click();
  assert(await cell(a, 1, 4).evaluate((el) => el === document.activeElement), "Focus the inserted column");
  await a.keyboard.insertText("Owner");
  await cell(c, 3, 4).fill("Scribe");
  await cell(c, 3, 4).selectText();
  await click(c, "Bold");
  await a.waitForFunction(
    () => document.querySelector('[aria-label="Row 3, column 4"]')?.value === "**Scribe**"
  );
  await cell(c, 3, 4).press("Control+b");
  assert.equal(await cell(c, 3, 4).inputValue(), "Scribe");
  await a.getByText("Draft saved", { exact: true }).waitFor({ timeout: 35000 });
  await saved("| Scribe |");
  const pasteRange = () =>
    cell(a, 3, 1).evaluate((el) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "Quarter 2\tTask A\nQ3\tTask B");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
  await cell(a, 3, 1).focus();
  a.once("dialog", (d) => d.dismiss());
  await pasteRange();
  assert.equal(await cell(a, 4, 2).count(), 0);
  a.once("dialog", (d) => d.accept());
  await pasteRange();
  await cell(b, 4, 2).waitFor();
  assert.equal(await cell(b, 4, 2).inputValue(), "Task B");
  await cell(b, 4, 1).press("Tab");
  assert(await cell(b, 4, 2).evaluate((el) => el === document.activeElement));
  await cell(b, 2, 1).fill("Q1 updated");
  await a.waitForFunction(
    () => document.querySelector('.wr-grid [aria-label="Row 2, column 1"]').value === "Q1 updated"
  );
  await cell(a, 3, 1).press("Control+z");
  await cell(b, 4, 2).waitFor({ state: "detached" });
  assert.equal(await cell(b, 3, 2).inputValue(), "");
  assert.equal(await cell(a, 2, 1).inputValue(), "Q1 updated");
  await cell(a, 3, 1).press("Control+y");
  await cell(c, 4, 2).waitFor();
  assert.equal(await cell(c, 4, 2).inputValue(), "Task B");
  console.log("Spreadsheet range, Tab, undo preserving a peer edit and redo verified.");
  console.log("Pasted linked evidence and checklist. Edited a new row and column across peers.");
  await c.context().setOffline(true);
  await c.locator('[data-coedit="offline"]').waitFor();
  await cell(c, 3, 4).fill("Backup scribe");
  await c.waitForFunction(() =>
    Object.keys(localStorage).some(
      (k) => k.startsWith("stoke.unsaved.") && localStorage[k].includes("Backup scribe")
    )
  );
  await c.goto("about:blank");
  await type(b, "Control+End", "Closing report");
  await waitText(b, "Closing report");
  await saved("Closing report");
  assert(minutes(await api(ref + "-draft")).includes("Closing report"));
  await c.context().setOffline(false);
  await c.goto(url);
  await click(c, "Review local changes");
  await click(c, "Merge into draft");
  await a.waitForFunction(() =>
    [...document.querySelectorAll(".wr-grid textarea")].some((el) => el.value === "Backup scribe")
  );
  await saved("Backup scribe");
  console.log("Recovered an offline cell after a peer saved the end of the week.");
  // Paste an actual PNG from memory and decode the published page-owned Binary.
  await canvas(a).focus();
  await a.keyboard.press("Control+End");
  await canvas(a).evaluate(async (el) => {
    const chart = document.createElement("canvas");
    chart.width = 160;
    chart.height = 40;
    chart.getContext("2d").fillText("Friday Q4", 10, 20);
    const png = await new Promise((done) => chart.toBlob(done, "image/png"));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([png], "quarter.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await a.getByLabel("Image description").fill("Friday Q4 diagram");
  const posted = (type) =>
    a.waitForResponse((r) => r.request().method() === "POST" && r.url() === origin + "/fhir/" + type);
  const [uploaded] = await Promise.all([
    posted("Binary"),
    a.getByRole("dialog").getByRole("button", { name: "Insert", exact: true }).click(),
  ]);
  assert.equal(uploaded.status(), 201);
  const image = await uploaded.json();
  assert.equal(image.securityContext.reference, ref);
  assert(image.id && !image.data);
  let attached;
  try {
    await saved("Friday Q4 diagram");
    await canvas(a).focus();
    await a.keyboard.press("Control+End");
    await a.keyboard.insertText("\n\nEvidence: ");
    await click(a, "Insert");
    await click(a, "Attachment");
    const name = "wgm-follow-up.csv",
      buffer = Buffer.from("Quarter,Owner\nQ2,Backup scribe\n");
    const [chooser] = await Promise.all([a.waitForEvent("filechooser"), click(a, "Attach file")]);
    const [created] = await Promise.all([
      posted("DocumentReference"),
      chooser.setFiles({ name, mimeType: "text/csv", buffer }),
    ]);
    assert.equal(created.status(), 201);
    const link = await created.json();
    assert(link.id);
    attached = link;
    await a
      .getByRole("dialog")
      .getByRole("button", { name: "Insert link", exact: true })
      .click({ timeout: 6000 });
    console.log("Attached a CSV from the editor and inserted its link.");
    await saved("wgm-follow-up.csv");
    await click(a, "Review changes");
    await click(a, "Publish");
    await a.waitForURL(origin + "/p/*/" + id);
    const published = minutes(await api(ref));
    assert(published.includes(source), "Original imported week must remain intact");
    for (const marker of [
      "Opening Notes",
      "[Issue record](/browse/FHIR-60100)",
      "[x] Review",
      "| Quarter 2 | Task A | Check implementation | Backup scribe |",
      "| Q3 | Task B |",
      "Q1 updated",
      "Closing report",
    ]) {
      assert(published.split(marker).length === 2, "Missing or duplicated edit: " + marker);
    }
    await a.locator('.folio-article a[href="/browse/FHIR-60100"]').first().waitFor();
    await b.setViewportSize({ width: 390, height: 840 });
    await b.goto(a.url());
    await b.locator(".shared-files").waitFor();
    const diagram = b.locator('.folio-article img[alt="Friday Q4 diagram"]');
    await diagram.scrollIntoViewIfNeeded();
    await diagram.evaluate((el) => el.decode());
    assert.equal(await diagram.evaluate((el) => el.naturalWidth), 160);
    console.log("Pasted and published an image that decoded on the reader.");
    const href = link.content[0].attachment.url;
    assert.equal(
      await b.locator(".folio-article a").filter({ hasText: name }).first().getAttribute("href"),
      href
    );
    const fileLink = b.locator(".shared-file a").filter({ hasText: name });
    await fileLink.waitFor();
    console.log("Attachment visible to reader");
    const [file] = await Promise.all([b.waitForEvent("download"), fileLink.click()]);
    assert.equal(file.suggestedFilename(), name);
    assert(buffer.equals(await fs.readFile(await file.path())));
    assert(
      await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "Reader must fit phone width"
    );
    assert.deepEqual(errors, []);
    console.log(
      "Published week intact. Phone-width reader received the CSV and downloaded the original bytes."
    );
    await api("DocumentReference/" + link.id, "DELETE", undefined, link.meta.versionId);
    attached = undefined;
    await b.locator(".shared-file a").filter({ hasText: name }).waitFor({ state: "detached" });
    console.log("Attachment removal reached the second browser.");
  } finally {
    if (attached) await api("DocumentReference/" + attached.id, "DELETE", undefined, attached.meta.versionId);
    await api("Binary/" + image.id, "DELETE", undefined, image.meta.versionId);
  }
};
