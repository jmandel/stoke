const assert = require("node:assert/strict");
module.exports = async function (browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pages = [],
    errors = [];
  const sessions = new Map();
  const url = root + "/pages/wgm-week";
  const selectors = ".folio-canvas .cm-content";
  const tokens = ["Clarify whether the example includes a time zone.", "Sam will update the wording."];
  async function open(person, width) {
    const p = await browser.newPage({ viewport: { width, height: 950 }, serviceWorkers: "block" });
    pages.push(p);
    p.setDefaultTimeout(12000);
    await p.route("**/*", (r) => (new URL(r.request().url()).origin === root ? r.continue() : r.abort()));
    p.on("request", r => {
      if (r.url() !== root + "/fhir/$process-message" || sessions.has(p)) return;
      const header = r.postDataJSON().entry[0].resource;
      if (header.eventCoding.code === "join") sessions.set(p, header.source.endpoint);
    });
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("response", (r) => {
      if (r.status() >= 400 && !(r.status() === 404 && new URL(r.url()).pathname.startsWith("/fhir/Basic/pref-")))
        console.error("wiki", r.status(), new URL(r.url()).pathname);
    });
    if (person) await p.addInitScript((id) => localStorage.setItem("stoke.person", id), person);
    await p.goto(url + (person ? "/edit" : ""));
    return p;
  }
  async function read(suffix = "") {
    const response = await fetch(root + "/fhir/Composition/wgm-week" + suffix, { redirect: "error" });
    assert.equal(response.status, 200);
    return response.json();
  }
  const sections = (r) => JSON.stringify(r.section);
  try {
    const before = await read();
    const outline = await (await fetch(root + "/fhir/Group/community/$outline", { redirect: "error" })).json();
    assert.equal(outline.length, 2);
    assert.equal(outline.find((r) => r.id === "wgm-week")?.parent, "meeting-notes");
    await require("./engine-attendance-navigation.cjs")(browser, root);
    const editors = await Promise.all(["drew", "sam"].map((person) => open(person, 1366)));
    await Promise.all(
      editors.map(async (p, i) => {
        await p.locator(selectors).waitFor();
        await p.getByText("2 editing", { exact: true }).waitFor();
        await p.locator(".folio-canvas .wgm-panel").getByText("No marks recorded yet.").waitFor();
        await p.locator(".folio-title").focus();
        await p.keyboard.press(i ? "Control+Home" : "Control+End");
        if (!i) await p.keyboard.press("ArrowLeft");
      })
    );
    const names = ["Sam Park", "Drew Vale"];
    const peers = (selector) => editors.map((p, i) => p.locator(selector).filter({ hasText: names[i] }));
    const markers = peers(".folio-title-peer");
    await Promise.all(markers.map((el) => el.waitFor()));
    const getOffset = () => editors[0].locator(".folio-title").evaluate((t) => t.selectionStart);
    const initial = await getOffset();
    const x = (await markers[1].boundingBox()).x;
    await editors[1].keyboard.insertText("New ");
    await editors[0].waitForFunction(() => document.querySelector(".folio-title").value.startsWith("New "));
    assert.equal(await getOffset(), initial + 4);
    await editors[1].waitForFunction(
      (left) => document.querySelector(".folio-title-peer")?.getBoundingClientRect().left > left + 5, x
    );
    await editors[1].locator(".folio-title").fill(before.title);
    await editors[0].waitForFunction((t) => document.querySelector(".folio-title").value === t, before.title);
    assert.equal(await getOffset(), initial);
    await Promise.all(
      editors.map(async (p, i) => {
        await p
          .locator(selectors + " .cm-line")
          .filter({ hasText: i ? "Follow-up owner:" : "Decision summary:" })
          .first()
          .click();
        await p.keyboard.press("End");
      })
    );
    await Promise.all(markers.map((el) => el.waitFor({ state: "detached" })));
    await Promise.all(peers(".cm-ySelectionInfo").map((el) => el.waitFor()));
    console.log("WGM editors saw each other’s title and body cursors");
    await Promise.all(editors.map((p, i) => p.keyboard.insertText(" " + tokens[i])));
    await Promise.all(
      editors.map(async (p) => {
        for (const token of tokens)
          await p.locator(selectors).getByText(token, { exact: false }).first().waitFor();
        await p.getByText("Draft saved", { exact: true }).waitFor();
      })
    );
    const draft = await read("-draft");
    assert.equal(draft.status, "preliminary");
    const collaborators = ["Practitioner/drew", "Practitioner/sam"];
    assert.deepEqual(draft.author.map((a) => a.reference).sort(), collaborators);
    assert.deepEqual((await read()).section, before.section);
    assert(sections(draft).includes("Decision summary: " + tokens[0]));
    assert(sections(draft).includes("Follow-up owner: " + tokens[1]));
    assert.deepEqual(draft.section.slice(1), before.section.slice(1));
    console.log("WGM shared draft saved");
    const publisher = editors[0];
    // Refuse a delete and keep the same editor running. Force the editor
    // initiating discard to own autosave so a peer cannot mask a dead timer.
    await editors[1].getByRole("button", { name: "Close", exact: true }).click();
    await editors[1].locator(".folio-article").waitFor();
    const button = (name) => publisher.getByRole("button", {name, exact:true});
    const dialog = publisher.getByRole("dialog");
    const draftPath = root + "/fhir/Composition/wgm-week-draft";
    const deny = async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      assert.equal(route.request().headers()["if-match"], 'W/"' + draft.meta.versionId + '"');
      await route.fulfill({status:403,json:{resourceType:"OperationOutcome",issue:[{diagnostics:"Discard refused"}]}});
    };
    await publisher.route(draftPath, deny);
    await button("Discard changes").click();
    await button("Discard draft").click();
    await dialog.getByRole("alert").filter({hasText:"Discard refused"}).waitFor();
    await publisher.unroute(draftPath, deny);
    await button("Keep editing").click();
    const saved = publisher.waitForResponse(r => r.url() === draftPath && r.request().method() === "PUT" && r.ok());
    await publisher.locator(".folio-title").fill("Revised meeting minutes");
    await saved;
    const revised = await read("-draft");
    assert.equal(revised.title, "Revised meeting minutes");
    assert.deepEqual(revised.section, draft.section);
    console.log("Refused discard stayed visible and the next edit autosaved");
    await publisher.getByRole("button", { name: "Preview", exact: true }).click();
    const roll = publisher.locator(".folio-preview .wgm-panel");
    await roll.getByText("No marks recorded yet.").waitFor();
    const { key, save } = await require("./engine-attendance.cjs")(root);
    await roll.getByText("Joined 10:15").waitFor();
    assert.equal((await read("-draft")).meta.versionId, revised.meta.versionId);
    console.log("Attendance updated the live preview independently");
    await publisher.getByRole("button", { name: "Markdown", exact: true }).click();
    await publisher.getByRole("button", { name: "Review changes", exact: true }).click();
    const summary = dialog.getByLabel("Change summary");
    await summary.fill("Clarified meeting decisions");
    let attempts = 0;
    await publisher.route(root + "/fhir/Composition/wgm-week/$publish", async route => {
      attempts++;
      if (attempts === 1) {
        // Send an obsolete precondition through to the actual server.
        const response = await route.fetch({headers: {...route.request().headers(), "if-match": 'W/"1"'}});
        assert.equal(response.status(),409);
        return route.fulfill({response});
      }
      assert.equal(route.request().headers()["if-match"], 'W/"' + revised.meta.versionId + '"');
      assert.equal(route.request().headers()["x-stoke-page-version"], before.meta.versionId);
      const response = await route.fetch();
      assert(response.ok());
      // Exercise both a dropped connection and an ambiguous gateway response
      // after the real application and bridge have committed the publication.
      if (process.argv.includes("--mixed")) return route.abort("failed");
      return route.fulfill({status:502,body:"Bad Gateway"});
    });
    await button("Publish").click();
    await button("Review latest changes").click();
    await button("Publish").waitFor();
    assert.equal(await summary.inputValue(), "Clarified meeting decisions");
    assert.equal((await read()).meta.versionId, "1");
    await button("Publish").click();
    await publisher.locator(".folio-article").waitFor();
    assert.equal(attempts, 2);
    console.log("Conflict required confirmation and a lost response did not duplicate publication");
    const after = await read();
    assert.equal(after.title, revised.title);
    assert.equal(after.meta.versionId, "2");
    assert.deepEqual(after.section, draft.section);
    const proof = await (
      await fetch(root + "/fhir/Provenance?target=Composition/wgm-week", { redirect: "error" })
    ).json();
    assert.equal(proof.total, 1);
    assert.deepEqual(proof.entry[0].resource.agent.map((a) => a.who.reference).sort(), collaborators);
    assert.equal(proof.entry[0].resource.target[0].reference, "Composition/wgm-week/_history/2");
    const sources = proof.entry[0].resource.entity.map((e) => e.what.reference);
    assert.deepEqual(sources, [
      "Composition/wgm-week-draft/_history/" + revised.meta.versionId,
      "Questionnaire/wgm-fhiri/_history/1",
      key + "/_history/1",
    ]);
    await save("Corrected to 10:20", 1);
    const archivedDraft = await (await fetch(root + "/fhir/" + sources[0])).json();
    assert.deepEqual(archivedDraft.section, draft.section);
    const pinned = await (await fetch(root + "/fhir/" + sources[2])).json();
    assert.equal(pinned.item[0].item[1].answer[0].valueString, "Joined 10:15");
    assert.deepEqual((await read("/_history/1")).section, before.section);
    const reader = await open(null, 390);
    const article = reader.locator(".folio-article");
    await article.waitFor();
    await article.getByText("Corrected to 10:20").waitFor();
    const content = await article.innerText();
    for (const text of tokens) assert.equal(content.split(text).length, 2, text);
    for (const text of ["Friday", "Next meeting"]) assert(content.includes(text), text);
    assert(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await article.locator("table").count(), 20);
    // The lowest tab session leads. Reuse the two real tabs, preserving their IDs.
    assert.equal(sessions.size, 2);
    const [leader, follower] = [...editors].sort((a,b) => sessions.get(a) < sessions.get(b) ? -1 : 1);
    await require("./engine-wiki-recovery.cjs")(publisher, root, after, leader, follower);
    await editors[1].close();
    assert.equal(attempts, 2);
    await require("./engine-wiki-agent.cjs")(publisher, root, after);
    await require("./engine-wiki-first-save.cjs")(root);
    await require("./engine-authoring.cjs")(publisher, root);
    assert.deepEqual(errors, []);
    console.log("WGM published with both contributors, version 1 retained, 20 quarters visible on mobile");
  } catch (e) {
    for (const p of pages) if (!p.isClosed()) console.error((await p.locator("body").innerText()).slice(0, 500));
    throw e;
  } finally {
    await Promise.all(pages.map((p) => p.close()));
  }
};
