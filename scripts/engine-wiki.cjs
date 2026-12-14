const assert = require("node:assert/strict");
module.exports = async function (browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pages = [],
    errors = [];
  const url = root + "/pages/wgm-week";
  const selectors = ".folio-canvas .cm-content";
  const tokens = ["Clarify whether the example includes a time zone.", "Sam will update the wording."];
  async function open(person, width) {
    const p = await browser.newPage({ viewport: { width, height: 950 }, serviceWorkers: "block" });
    pages.push(p);
    p.setDefaultTimeout(12000);
    await p.route("**/*", (r) => (new URL(r.request().url()).origin === root ? r.continue() : r.abort()));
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
    const editors = await Promise.all(["drew", "sam"].map((person) => open(person, 1366)));
    await Promise.all(
      editors.map(async (p, i) => {
        await p.locator(selectors).waitFor();
        await p.getByText("2 editing", { exact: true }).waitFor();
        await p.locator(".folio-canvas .wgm-panel").getByText("No marks recorded yet.").waitFor();
        await p
          .locator(selectors + " .cm-line")
          .filter({ hasText: i ? "Follow-up owner:" : "Decision summary:" })
          .first()
          .click();
        await p.keyboard.press("End");
      })
    );
    console.log("WGM editors joined");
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
    await publisher.getByRole("button", { name: "Preview", exact: true }).click();
    const roll = publisher.locator(".folio-preview .wgm-panel");
    await roll.getByText("No marks recorded yet.").waitFor();
    const { key, save } = await require("./engine-attendance.cjs")(root);
    await roll.getByText("Joined 10:15").waitFor();
    assert.equal((await read("-draft")).meta.versionId, draft.meta.versionId);
    console.log("Attendance updated the live preview independently");
    await publisher.getByRole("button", { name: "Source", exact: true }).click();
    await publisher.getByRole("button", { name: "Review changes", exact: true }).click();
    await publisher.getByRole("button", { name: "Publish", exact: true }).click();
    await publisher.locator(".folio-article").waitFor();
    const after = await read();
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
      "Composition/wgm-week-draft/_history/" + draft.meta.versionId,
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
    assert.deepEqual(errors, []);
    console.log("WGM published with both contributors, version 1 retained, 20 quarters visible on mobile");
  } catch (e) {
    for (const p of pages) console.error((await p.locator("body").innerText()).slice(0, 500));
    throw e;
  } finally {
    await Promise.all(pages.map((p) => p.close()));
  }
};
