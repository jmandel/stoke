const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  const p = await browser.newPage({ viewport: { width: 1280, height: 880 }, serviceWorkers: "block" });
  const errors = [];
  p.setDefaultTimeout(8000);
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("response", (r) => {
    if (r.status() >= 400 && r.status() !== 412 && r.url().includes("Questionnaire"))
      console.error(r.status(), r.url());
  });
  await p.route("**/*", (r) => (new URL(r.request().url()).origin === root ? r.continue() : r.abort()));
  const shot = async (name) => {
    if (process.env.FORM_SHOTS) await p.screenshot({ path: process.env.FORM_SHOTS + "/" + name + ".png" });
  };
  const button = (name) => p.getByRole("button", { name, exact: true });
  const answer = "Use smaller breakouts";
  try {
    await p.addInitScript(() => localStorage.setItem("stoke.person", "drew"));
    await p.goto(root + "/pages/wgm-week/edit");
    await p.locator(".folio-canvas .cm-content").focus();
    await p.keyboard.press("Control+End");
    await p.locator(".folio-insert").click();
    await button("Add a form").click();
    const choice = p.locator(".folio-form-list button").filter({ hasText: "Workshop feedback" });
    await choice.getByText(/^[1-9][0-9]* responses?$/).waitFor();
    await shot("choices");
    const popup = p.waitForEvent("popup");
    await p.getByRole("link", { name: "New form" }).click();
    const builder = await popup;
    builder.setDefaultTimeout(7500);
    await builder.getByPlaceholder("What are you asking for?").fill("Meeting suggestions");
    await builder.getByLabel("Question or heading").fill("What should change next time?");
    const published = builder.waitForResponse(
      (r) => r.url() === root + "/fhir/Questionnaire" && r.request().method() === "POST",
    );
    await builder.getByRole("button", { name: "Publish form" }).click();
    const form = await published;
    const formId=(await form.json()).id;
    assert.equal(form.status(), 201, await form.text());
    // The publication handoff must restore the editor and select this exact version.
    await p.locator(".folio-form h3").filter({ hasText: "Meeting suggestions" }).waitFor();
    await builder.close();
    await p.locator(".folio-form-notice").getByText("Your answers will be public.").waitFor();
    await p.locator(".folio-form input[type=text]").fill(answer);
    await shot("fill");
    const receipt = p.waitForResponse(
      (r) => r.url() === root + "/fhir/QuestionnaireResponse" && r.request().method() === "POST",
    );
    await button("Save and insert").click();
    const result = await receipt;
    assert.equal(result.status(), 201);
    const qr = await result.json();
    assert.equal(qr.subject, undefined);
    assert.equal(qr.status, "in-progress");
    const collection = qr.extension.find((e) => e.url.endsWith("/form-collection")).valueReference.reference;
    assert.match(collection, /^Basic\//);
    const block = p.locator(".page-form");
    await block.getByText(answer, { exact: true }).waitFor();
    await block.getByRole("button", { name: "Edit form" }).waitFor();
    await shot("editor");
    await button("Preview").click();
    await p.locator(".folio-preview .page-form").getByText(answer).waitFor();
    await button("Review changes").click();
    await button("Publish").click();
    await p.locator(".folio-canvas").waitFor({ state: "detached" });
    await button("Review changes").waitFor({ state: "detached" });
    await p.locator(".folio-article .page-form").getByText(answer).waitFor();
    const page = await (await fetch(root + "/fhir/Composition/wgm-week")).json();
    const saved = JSON.stringify(page.section);
    assert(saved.includes("QuestionnaireResponse/" + qr.id) && !saved.includes(answer));
    await p.setViewportSize({ width: 390, height: 844 });
    await p.reload();
    await block.getByText(answer).waitFor();
    await block.scrollIntoViewIfNeeded();
    assert(await block.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await shot("mobile");
    // A second signed-in editor can update this exact document without leaving the page.
    const reader = await browser.newPage({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
    reader.setDefaultTimeout(8000);
    await reader.addInitScript(() => localStorage.setItem("stoke.person", "sam"));
    await reader.route("**/*", (r) => (new URL(r.request().url()).origin === root ? r.continue() : r.abort()));
    await reader.goto(root + "/pages/wgm-week");
    await reader.locator(".page-form").getByRole("button", { name: "Edit form" }).click();
    const dialog = reader.getByRole("dialog", { name: "Meeting suggestions" });
    const textField = dialog.locator("input[type=text]");
    assert.equal(await textField.inputValue(), answer);
    await textField.fill("Revised answer");
    const amendment = reader.waitForResponse(
      (r) => r.url().endsWith("/QuestionnaireResponse/" + qr.id) && r.request().method() === "PUT",
    );
    await dialog.getByRole("button", { name: "Save changes" }).click();
    const updated = await amendment;
    assert.equal(updated.status(), 200, await updated.text());
    const amended = await updated.json();
    assert.equal(amended.subject, undefined);
    assert.equal(amended.status, "in-progress");
    assert.equal(amended.id, qr.id);
    assert.equal(
      amended.extension.find((e) => e.url.endsWith("/form-collection")).valueReference.reference,
      collection,
    );
    await dialog.waitFor({ state: "detached" });
    await reader.locator(".page-form").getByText("Revised answer", { exact: true }).waitFor();
    // One versioned page, one answer set, two editors. Conversion also crosses
    // the shared room and preserves the published version with its answers.
    await p.setViewportSize({width:1280,height:880});
    await p.goto(root + "/pages/new?space=FHIRI&questionnaire="+formId);
    await p.getByPlaceholder("Give the page a name").fill("Workshop decisions");
    await p.getByText(/Start with shared fields/).waitFor();
    await button("Create draft").click();
    const field=p.locator(".sf-prose .cm-content").first();
    await field.click();
    await p.keyboard.type("Publish the notes");
    const tools=p.getByRole("group",{name:"Page tools"});
    await p.keyboard.press("Home");
    await p.keyboard.press("Shift+End");
    await tools.getByRole("button",{name:"Bold",exact:true}).click();
    await button("Markdown").click();
    assert.equal((await field.innerText()).trim(),"**Publish the notes**");
    await button("Write").click();
    await tools.getByRole("button",{name:"Undo",exact:true}).click();
    await button("Markdown").click();
    assert.equal((await field.innerText()).trim(),"Publish the notes");
    await button("Write").click();
    await tools.getByRole("button",{name:"Page outline"}).click();
    await p.getByRole("dialog").getByText("What should change next time?").click();
    await p.waitForFunction(()=>document.activeElement.classList.contains("cm-content"));
    await reader.goto(p.url());
    const other=reader.locator(".sf-prose .cm-content").first();
    await other.filter({hasText:"Publish the notes"}).waitFor();
    await other.click();
    await reader.keyboard.press("Control+End");
    await reader.keyboard.type(" on Friday");
    await field.filter({hasText:"on Friday"}).waitFor();
    await button("Preview").click();
    await p.locator(".folio-preview").getByText("Publish the notes on Friday").waitFor();
    await button("Review changes").click();
    await button("Publish").click();
    await p.locator(".structured-document").getByText("Publish the notes on Friday").waitFor();
    const url=p.url(), endpoint=root+"/fhir/Composition/"+new URL(url).pathname.split("/").pop();
    const structured=await (await fetch(endpoint)).json();
    assert.equal(structured.contained[0].item[0].answer[0].valueString,"Publish the notes on Friday");
    const siblings=p.getByRole("link",{name:"Pages using this template"});
    await siblings.click();
    const publishedPage=p.locator(".fc-page").filter({hasText:"Workshop decisions"});
    await publishedPage.click();
    await siblings.waitFor();
    assert.equal(p.url(),url);
    await p.goto(url+"/edit");
    await reader.goto(url+"/edit");
    await other.waitFor();
    await button("Convert to freeform").click();
    await p.getByRole("dialog").getByRole("button",{name:"Convert to freeform"}).click();
    await reader.locator(".folio-canvas .cm-content").filter({hasText:"Publish the notes on Friday"}).waitFor();
    await other.waitFor({state:"detached"});
    await button("Review changes").click();
    await button("Publish").click();
    await p.locator(".folio-article").getByText("Publish the notes on Friday").waitFor();
    assert.equal(p.url(),url);
    assert.equal((await (await fetch(endpoint)).json()).contained,undefined);
    assert((await (await fetch(endpoint+"/_history/"+structured.meta.versionId)).json()).contained);
    assert.equal(await siblings.count(),0);
    await p.goto(root+"/forms?tab=pages&template="+formId);
    await p.getByText(/No pages match|Published pages with structured fields/).waitFor();
    assert.equal(await publishedPage.count(),0);
    console.log("Structured page, directory, two editors, publication, conversion and version history passed");
    await reader.close();
    await p.goto(root + "/pages/archive-workshop");
    const archive = p.locator(".page-form");
    await archive.first().getByText("More examples", { exact: true }).waitFor();
    await archive.getByRole("cell", { name: "<b>Earlier start</b>" }).waitFor();
    assert.equal(await archive.locator("tbody tr").count(), 2);
    assert.equal(await archive.getByText("Other page only").count(), 0);
    await archive.getByText("History (2)").click();
    await archive.nth(2).getByText("<b>Earlier start</b>").waitFor();
    await archive.nth(3).getByText("closed", { exact: true }).waitFor();
    await archive.getByText(/responses are unavailable/).waitFor();
    assert.equal(await archive.getByText("Edit response").count(), 0);
    await shot("archive");
    assert.equal(await archive.nth(3).getByRole("link", { name: "Fill out" }).count(), 0);
    await p.goto(root + "/pages/archive-workshop");
    await p.locator(".page-form").first().getByRole("link", { name: "View response" }).first().click();
    await p.getByText(/This archived response is read-only/).waitFor();
    await p.goto(p.url() + "?edit=1");
    await p.getByText(/This archived response is read-only/).waitFor();
    assert.equal(await button("Save amendment").count(), 0);
    await p.goto(root + "/pages/new?space=FHIRI");
    await p.getByPlaceholder("Give the page a name").fill("Feedback from the workshop");
    await button("Create draft").click();
    await p.locator(".folio-canvas .cm-content").focus();
    await p.locator(".folio-insert").click();
    await button("Add a form").click();
    await p.getByLabel("Find a form").fill("workshop");
    await choice.click();
    // A new draft can host an empty shared form, even when its template has required questions.
    await p.locator(".folio-form-notice").getByText("Your answers will be public.").waitFor();
    assert.equal(await button("Collect responses").count(), 0);
    const unfinished = p.waitForResponse(
      (r) => r.url() === root + "/fhir/QuestionnaireResponse" && r.request().method() === "POST",
    );
    await button("Save and insert").click();
    const firstSave = await unfinished;
    assert.equal(firstSave.status(), 201, await firstSave.text());
    const empty = await firstSave.json();
    assert.equal(empty.status, "in-progress");
    assert.equal(empty.item?.length || 0, 0);
    await block.getByText(/No answers yet/).waitFor();
    await shot("empty");
    await block.getByRole("button", { name: "Edit form" }).click();
    const editor = p.getByRole("dialog", { name: "Workshop feedback" });
    await editor.locator("input[type=text]").fill("Workshop agenda");
    await editor.getByRole("button", { name: "Save changes" }).click();
    await block.getByText("Workshop agenda", { exact: true }).waitFor();
    // Reuse another page's shared form without creating a separate copy.
    await insertForm();
    await button("Show a response").click();
    await p.getByLabel("Find a collection").fill("Meeting suggestions");
    await p.locator(".folio-form-list button").filter({ hasText: "Meeting suggestions" }).click();
    const second = "Revised answer";
    await p.locator(".folio-form-list button").filter({ hasText: second }).click();
    await p.locator(".folio-form-preview .page-form").getByText(second, { exact: true }).waitFor();
    await button("Insert response").click();
    await block.getByText(second, { exact: true }).waitFor();
    await button("Review changes").click();
    await button("Publish").click();
    await p.locator(".folio-article .page-form").getByText(second).waitFor();
    assert.equal(await p.getByText(answer).count(), 0);
    const destination = p.url();
    const docId = new URL(destination).pathname.split("/").pop();
    const body = JSON.stringify((await (await fetch(root + "/fhir/Composition/" + docId)).json()).section);
    assert(body.includes("QuestionnaireResponse/" + qr.id) && body.includes("QuestionnaireResponse/" + empty.id));
    console.log(
      "Shared form editor, second participant, unpublished home, blank required field and exact reuse passed",
    );
    async function insertForm() {
      await p.locator(".folio-canvas .cm-content").focus();
      await p.keyboard.press("Control+End");
      await p.keyboard.press("Enter");
      await p.locator(".folio-insert").click();
      await button("Add a form").click();
    }
    async function publish() {
      await button("Review changes").click();
      await button("Publish").click();
      await p.locator(".folio-canvas").waitFor({ state: "detached" });
      await p.locator(".folio-article").waitFor();
    }
    await p.setViewportSize({ width: 1280, height: 880 });
    await p.goto(root + "/pages/wgm-week/edit");
    const collectionIds = new Map();
    for (const visibility of ["readers", "private", "register"]) {
      await insertForm();
      await choice.click();
      await button("Collect responses").click();
      const title = "Workshop suggestions " + visibility;
      await p.getByLabel("Collection name").fill(title);
      if (visibility === "register") await p.getByLabel("How should people work?").selectOption("shared");
      else
        await p
          .getByLabel("Who can read responses?")
          .selectOption(visibility === "readers" ? "private" : "readers");
      await button("Review collection").click();
      const create = p.waitForResponse((r) => r.request().method() === "PUT" && r.url().includes("/Basic/fc-"));
      await button("Create collection").click();
      const created = await create;
      assert(created.ok(), await created.text());
      collectionIds.set(visibility, new URL(created.url()).pathname.split("/").pop());
      await p.getByLabel("Show on this page").selectOption("table");
      await p.locator(".folio-form-preview .page-form-title").waitFor();
      await button("Insert collection").click();
      await p.locator(".folio-canvas .page-form").filter({ hasText: title }).first().waitFor();
    }
    await publish();
    await p.goto(destination + "/edit");
    await insertForm();
    await button("Fill out a collection").click();
    const registerTitle = "Workshop suggestions register";
    await p.getByLabel("Find a collection").fill(registerTitle);
    await p.locator(".folio-form-list button").filter({ hasText: registerTitle }).click();
    const partial = p.waitForResponse(
      (r) => r.url() === root + "/fhir/QuestionnaireResponse" && r.request().method() === "POST",
    );
    await button("Save and insert").click();
    const entry = await partial;
    assert.equal(entry.status(), 201, await entry.text());
    const record = await entry.json();
    assert.equal(record.status, "in-progress");
    assert.equal(
      record.extension.find((e) => e.url.endsWith("/form-collection")).valueReference.reference,
      "Basic/" + collectionIds.get("register"),
    );
    await p
      .locator(".folio-canvas .page-form")
      .filter({ hasText: registerTitle })
      .getByText(/No answers yet/)
      .waitFor();
    const ids = new Map();
    for (const visibility of ["readers", "private"]) {
      await insertForm();
      await button("Fill out a collection").click();
      const title = "Workshop suggestions " + visibility;
      await p.getByLabel("Find a collection").fill(title);
      await p.locator(".folio-form-list button").filter({ hasText: title }).click();
      const text = "Test submission " + visibility;
      await p.locator(".folio-form input[type=text]").fill(text);
      // Change the audience in the empty collection while the form is open.
      const url = root + "/fhir/Basic/" + collectionIds.get(visibility);
      const c = await (await fetch(url)).json();
      c.extension.find((x) => x.url.endsWith("/collection-visibility")).valueCode = visibility;
      const changed = await fetch(url, {
        method: "PUT",
        headers: {
          "x-stoke-acting-as": "drew",
          "Content-Type": "application/fhir+json",
          "If-Match": 'W/"' + c.meta.versionId + '"',
        },
        body: JSON.stringify(c),
      });
      assert.equal(changed.status, 200, await changed.text());
      const conflict = p.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith("/QuestionnaireResponse"),
      );
      await button(visibility === "readers" ? "Submit and insert collection link" : "Submit and insert").click();
      const stale = await conflict;
      assert.equal(stale.status(), 412, await stale.text());
      await button("Use these settings").waitFor();
      const audience = await p.locator(".folio-form-notice").innerText();
      assert.match(
        audience,
        visibility === "private" ? /Only you and collection managers/ : /Your answers will be public/,
      );
      await button("Use these settings").click();
      assert.equal(await p.locator(".folio-form input[type=text]").inputValue(), text);
      const result = p.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith("/QuestionnaireResponse"),
      );
      await button(visibility === "private" ? "Submit and insert collection link" : "Submit and insert").click();
      const saved = await result;
      assert.equal(saved.status(), 201, await saved.text());
      assert.equal(
        saved.request().postDataJSON().identifier.value,
        stale.request().postDataJSON().identifier.value,
      );
      const qr = await saved.json();
      assert.equal(
        qr.extension.find((e) => e.url.endsWith("/form-collection")).valueReference.reference,
        "Basic/" + collectionIds.get(visibility),
      );
      ids.set(visibility, qr.id);
      await p.locator(".folio-form").waitFor({ state: "detached" });
      await p.getByText("Draft saved", { exact: true }).waitFor();
      assert.equal(await button("Review local changes").count(), 0);
    }
    await publish();
    await p.locator(".folio-article .page-form").getByText("Test submission readers", { exact: true }).waitFor();
    await p.locator(".folio-article").getByRole("link", { name: "Open form collection" }).waitFor();
    const target = new URL(destination).pathname.split("/").pop();
    const placed = JSON.stringify((await (await fetch(root + "/fhir/Composition/" + target)).json()).section);
    assert(placed.includes("QuestionnaireResponse/" + ids.get("readers")));
    assert(!placed.includes(ids.get("private")) && !placed.includes("Test submission private"));
    await p.goto(root + "/pages/wgm-week");
    await p
      .locator(".folio-article .page-form")
      .filter({ hasText: registerTitle })
      .locator("tbody")
      .getByRole("button", { name: "Edit form" })
      .waitFor();
    for (const key of ids.keys())
      await p
        .locator(".folio-article .page-form tbody")
        .getByText("Test submission " + key, { exact: true })
        .waitFor();
    console.log("Cross-page answers, central collection tables and private collection links passed");
    assert.deepEqual(errors, []);
    console.log(
      "Form picker, submit, inline editor, preview, publish, mobile reload, response link, archive and new page passed",
    );
  } catch (e) {
    console.error(e, errors);
    console.error(
      (
        await p
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(-1400),
    );
    await shot("failed").catch(() => {});
    throw e;
  } finally {
    await browser.close();
  }
})();
