const assert = require("node:assert/strict");

// Run on the disposable wiki fixture after the published minutes checks.
module.exports = async function authoring(page, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const title = page.locator(".folio-title");
  const draft = async () => {
    const saved = page.waitForResponse(r =>
      r.request().method() === "PUT" && r.url().endsWith("-draft"));
    await button("Create draft").click();
    const result = await saved;
    assert.equal(result.status(), 201, await result.text());
    await title.waitFor();
    return result.json();
  };

  await page.goto(root + "/pages/new?space=FHIRI");
  await page.getByPlaceholder("Give the page a name").fill("Working notes");
  const blank = await draft();
  assert.equal(blank.title, "Working notes");
  assert.equal(blank.section, undefined);
  const path = root + "/fhir/Composition/" + blank.id;
  // Lose just the reply. The live read should confirm this save and clear
  // the failure even when the author has stopped typing.
  await page.route(path, async route => {
    const result = await route.fetch();
    assert.equal(result.status(), 200);
    assert.equal((await result.json()).title, "Revised working notes");
    await route.abort("failed");
  }, { times: 1 });
  const lost = page.waitForEvent("requestfailed", r => r.url() === path && r.method() === "PUT");
  await title.fill("Revised working notes");
  await lost;
  await page.getByText("Draft saved", { exact: true }).waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.reload();
  assert.equal(await title.inputValue(), "Revised working notes");

  await page.goto(root + "/pages/new?space=FHIRI&minutes&day=2026-11-09");
  await page.getByPlaceholder("Weekly work group call").fill("Planning call");
  await page.getByLabel("Agenda", { exact: true }).fill("Review meeting goals");
  const minutes = await draft();
  assert.equal(minutes.event[0].period.start, "2026-11-09");
  assert.match(JSON.stringify(minutes.section), /Review meeting goals/);
  console.log("Blank draft, lost autosave reply and meeting minutes creation passed");

  await page.goto(root + "/forms/new");
  await page.getByLabel("Title", { exact: true }).fill("Planning feedback");
  await page.getByLabel("Question or heading", { exact: true }).fill("Suggestion");
  const publication = page.waitForResponse(r => r.url() === root + "/fhir/Questionnaire" && r.request().method() === "POST");
  await button("Publish form").click();
  const q = await (await publication).json();
  const endpoint = root + "/fhir/QuestionnaireResponse";
  // Standalone drafts remain supported by FHIR. Collections only accept final answers.
  const identifier = { system:"https://stoke.exe.xyz/fhir/identifier/form-submission", value:crypto.randomUUID() };
  const saved = await page.request.post(endpoint, {
    headers: {"content-type":"application/fhir+json","x-stoke-acting-as":"drew",
      "if-none-exist":"identifier="+encodeURIComponent(identifier.system+"|"+identifier.value)},
    data: {resourceType:"QuestionnaireResponse",status:"in-progress",identifier,questionnaire:q.url+"|"+q.version},
  });
  assert.equal(saved.status(),201,await saved.text());
  assert.equal((await saved.json()).item,undefined);
  const answer = page.getByLabel("Suggestion", { exact: true });
  await page.goto(root + "/forms/collections/new?template=" + q.id + "&home=wgm-week");
  await button("Review collection").click();
  await button("Create collection").click();
  await page.getByRole("link", { name:"Fill out", exact:true }).click();
  await answer.waitFor();
  let original;
  await page.route(endpoint, async route => {
    const result = await route.fetch();
    assert.equal(result.status(), 201);
    original = await result.json();
    await route.abort("failed");
  }, { times: 1 });
  await answer.fill("First answer");
  await button("Submit response").click();
  await page.getByRole("alert").waitFor();
  await answer.fill("Second answer");
  await button("Submit response").click();
  await page.getByText(/Stoke saved an earlier version/).waitFor();
  assert.equal(await answer.inputValue(), "Second answer");
  const changed = page.waitForResponse(r => r.url() === endpoint + "/" + original.id && r.request().method() === "PUT");
  await button("Save amendment").click();
  const amended = await changed;
  assert.equal(amended.status(), 200, await amended.text());
  assert.equal((await amended.json()).item[0].answer[0].valueString, "Second answer");
  await page.waitForURL(root + "/responses/" + original.id);
  console.log("Empty form draft and revised answer after a lost submission reply passed");
};
