// Local synthetic fixture only. The coordinator amends the published dates
// after signup so that the same registration can vote on the server clock.
const assert = require("node:assert/strict");
async function openVoting(root, ballot) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const endpoint = root + "/fhir/Basic/$cycles";
  const headers = { "x-stoke-acting-as": "sim-ballot-chair", "content-type": "application/fhir+json" };
  const list = await fetch(endpoint, { headers, redirect: "error" });
  assert.equal(list.status, 200);
  const cycle = (await list.json()).cycles.find(c => c.code === "demo-Jan");
  const opens = new Date(Date.now() + 1800).toISOString();
  const amendment = {
    code: cycle.code, revision: cycle.revision, ballot, state: "scheduled",
    dates: { signup: cycle.signup, cutoff: opens, opens, ends: cycle.ends },
    reason: "Synthetic rehearsal of signup through voting",
  };
  const result = await fetch(endpoint, { method: "POST", headers, redirect: "error", body: JSON.stringify({
    resourceType: "Parameters", parameter: [
      { name: "action", valueCode: "amend" },
      { name: "cycle", valueString: JSON.stringify(amendment) },
    ],
  }) });
  assert.equal(result.status, 200, (await result.text()).slice(0, 500));
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(opens) - Date.now()) + 10));
}

module.exports = { openVoting };

// bash scripts/engine-check.sh --workspace --ballots --browser [--mixed]
module.exports.journey = async function (browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pages = [], errors = [];
  const round = "ballot-ips-cycle";
  const title = "International Patient Summary";
  const list = root + "/ballots?cycle=demo-Jan";
  const button = (area, name) => area.getByRole("button", { name, exact: true });
  const command = root + "/fhir/Questionnaire/" + round + "/$ballot";
  async function open(actor, width) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: width === 390, serviceWorkers: "block" });
    pages.push(page);
    page.setDefaultTimeout(12000);
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", r => new URL(r.request().url()).origin === root ? r.continue() : r.abort());
    await page.addInitScript(actor => localStorage.setItem("stoke.person", actor), actor);
    await page.goto(list);
    await page.getByRole("link", { name: title }).waitFor();
    return page;
  }
  async function fit(page, label) {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), label + " overflows");
    if (process.env.BALLOT_SCREEN)
      await page.screenshot({ path: process.env.BALLOT_SCREEN + "-" + page.viewportSize().width + "-" + label + ".png" });
  }
  async function confirm(page, actor, name, status) {
    const [res] = await Promise.all([page.waitForResponse(command), button(page, name).click()]);
    assert.equal(res.status(), status, (await res.text()).slice(0, 400));
    assert.equal(res.request().headers()["x-stoke-acting-as"], actor);
    const body = await res.json();
    assert.equal(body.subject.reference, "Practitioner/" + actor);
    assert.equal(body.author.reference, body.subject.reference);
    return { body, params: res.request().postDataJSON().parameter };
  }
  async function enroll(actor, width) {
    const page = await open(actor, width);
    const row = page.locator(".cycle-row").filter({ hasText: title });
    await fit(page, "list");
    await row.getByRole("checkbox").check();
    await button(page, "Sign up (1)").click();
    await page.getByLabel("Interest class").selectOption({ label: "Consumer" });
    await page.getByText(/Your registration is public in this demo/).waitFor();
    await fit(page, "review");
    const { body } = await confirm(page, actor, "Confirm signup", 201);
    await page.locator(".cycle-review").getByText(/Registered · No vote returned/).waitFor();
    await button(page, "Done").click();
    await button(page, "My ballots").click();
    await row.getByRole("link", { name: title }).click();
    const mine = page.locator(".ballot-mine");
    await mine.getByText("Registered", { exact: true }).waitFor();
    assert.equal(await button(mine, "Affirmative").count(), 0);
    await fit(page, "registered");
    return { page, actor, mine, signup: body };
  }
  async function vote({ page, actor, mine, signup }, choice) {
    await page.reload();
    await mine.getByText("No vote returned", { exact: true }).waitFor();
    await button(mine, choice).click();
    const organization = actor === "sim-ballot-b" ? "Example affiliate" : "Example organization";
    await page.getByRole("dialog").getByText(new RegExp(organization)).waitFor();
    await fit(page, "confirm");
    const { body, params } = await confirm(page, actor, "Confirm " + choice.toLowerCase(), 200);
    assert.equal(params.find(p => p.name === "registration").valueString, signup.id);
    assert.equal(params.find(p => p.name === "submissionVersion").valueString, signup.meta.versionId);
    assert.equal(body.id, signup.id);
    assert.equal(body.meta.versionId, "2");
    const phase = mine.locator(".ballot-phase");
    await phase.filter({ hasText: choice }).waitFor();
    await page.reload();
    await phase.waitFor();
    assert.equal(await phase.innerText(), choice);
    await fit(page, "voted");
    await page.goBack();
    await page.getByRole("link", { name: title }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("view"), "mine");
    assert.match(await page.locator(".cycle-row").filter({ hasText: title }).innerText(), new RegExp(choice, "i"));
  }
  async function issueWeight({ page, actor, signup }, previous, choice) {
    const code = choice.toLowerCase();
    await page.goto(root + "/browse/FHIR-1");
    const actions = page.locator(".ballot-actions");
    await button(actions, choice).click();
    await page.getByRole("dialog").getByText(`Overall position · ${previous} → ${choice}`).waitFor();
    const { body, params } = await confirm(page, actor, "Confirm " + code, 200);
    assert.equal(body.id, signup.id);
    assert.equal(body.meta.versionId, "3");
    assert.equal(params.find(p => p.name === "feedback").valueReference.reference, "Task/feedback");
    const comment = body.item.find(i => i.linkId === "comment");
    const answer = (items, id) => items.find(i => i.linkId === id).answer[0];
    assert.equal(answer(comment.item, "issue").valueReference.reference, "Task/feedback");
    assert.equal(answer(comment.item, "revision").valueString, "1");
    assert.equal(answer(comment.item, "choice").valueCoding.code, code);
    assert.equal(answer(body.item, "overall").valueCoding.code, code);
    await page.reload();
    await actions.getByText("My vote · " + choice).waitFor();
    await actions.getByRole("link", { name: /My submission/ }).click();
    await page.locator(".ballot-mine .ballot-phase").filter({ hasText: choice }).waitFor();
  }
  async function coordinatorNavigation(width) {
    const page = await open("sim-ballot-chair", width);
    const dialog = page.getByRole("dialog");
    const search = page.getByRole("searchbox", { name: "Search ballots" });
    await search.fill("Patient");
    await button(page, "Accepting signups").click();
    await page.waitForURL(url => url.searchParams.get("view") === "open" && url.searchParams.get("q") === "Patient");
    const filtered = page.url();
    await page.getByRole("link", { name: title }).press("Enter");
    await button(page, "Amend schedule").click();
    const detail = page.url();
    assert.equal(new URL(detail).searchParams.get("round"), round);
    const reason = "Coordinator schedule review " + width;
    await dialog.getByLabel("Public reason for the change").fill(reason);
    await button(dialog, "Review change").click();
    await button(dialog, "Confirm amendment").click();
    await page.getByText("Schedule amended", { exact: true }).waitFor();
    assert.equal(page.url(), detail, "Amending a ballot should preserve its filtered round link");
    await page.reload();
    await page.locator(".cycle-detail").getByText(reason, { exact: true }).waitFor();

    // Commit a new draft, then go Back before the dialog receives its reply.
    const endpoint = root + "/fhir/Basic/$cycles";
    let resume, commit;
    const delayed = new Promise(resolve => { resume = resolve; });
    const saved = new Promise(resolve => { commit = resolve; });
    await page.route(endpoint, async route => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      commit(response.status());
      await delayed;
      await route.fulfill({ response });
    });
    try {
      await button(page, "Create cycle").click();
      await dialog.getByLabel("Cycle name").fill("Test cycle");
      await dialog.getByLabel("Stable code").fill("test-" + width);
      await dialog.getByLabel("Announcement").fill("Draft schedule");
      await button(dialog, "Save draft").click();
      assert.equal(await Promise.race([saved, page.waitForTimeout(10000)]), 201);
      await page.goBack();
      await search.waitFor();
      assert.equal(page.url(), filtered);
    } finally {
      resume();
    }
    await page.getByText("Draft saved", { exact: true }).waitFor();
    assert.equal(page.url(), filtered, "A delayed save replaced the list after Back");
    assert.equal(await search.inputValue(), "Patient");
    assert.equal(await button(page, "Accepting signups").getAttribute("aria-pressed"), "true");
    await page.unroute(endpoint);
    await page.goForward();
    await page.locator(".cycle-detail").waitFor();
    assert.equal(page.url(), detail);

    // An active editor still opens a newly saved cycle and keeps Back useful.
    await page.goBack();
    await button(page, "Copy settings").click();
    const code = "copy-" + width;
    await dialog.getByLabel("Cycle name").fill("Copied cycle");
    await dialog.getByLabel("Stable code").fill(code);
    await button(dialog, "Save draft").click();
    await page.waitForURL(root + "/ballots?cycle=" + code);
    await button(page, "Edit draft").waitFor();
    await search.fill("Upcoming");
    await page.waitForURL(url => url.searchParams.get("q") === "Upcoming");
    const draft = page.url();
    await button(page, "Edit draft").click();
    await dialog.getByLabel("Announcement").fill("Edited announcement");
    await button(dialog, "Save draft").click();
    await page.locator(".ballot-screen p").filter({ hasText: "Edited announcement" }).waitFor();
    assert.equal(page.url(), draft, "Editing a draft cleared the search");
    await page.goBack();
    await search.waitFor();
    assert.equal(page.url(), filtered);
    await page.close();
  }
  try {
    const guest = await open("sim-ballot-d", 390);
    await guest.getByText("This account has no voting appointment.").waitFor();
    assert.equal(await button(guest, "Sign up").count(), 0);
    const desktop = await enroll("sim-ballot-b", 1366);
    const phone = await enroll("sim-ballot-c", 390);
    assert.notEqual(desktop.signup.id, phone.signup.id);
    for (const width of [1366, 390]) await coordinatorNavigation(width);
    console.log("Ballot amendments and delayed draft replies preserved the round, filters and history at both widths");
    await openVoting(root, "ips-cycle");
    await Promise.all([vote(desktop, "Affirmative"), vote(phone, "Abstain")]);
    await Promise.all([issueWeight(desktop, "Affirmative", "Negative"), issueWeight(phone, "Abstain", "Affirmative")]);
    console.log("Two voters crossed a legacy one-place signup cap and both issue votes survived reload");
    assert.deepEqual(errors, []);
    console.log("Two browser registrations retained identity through voting, reload and Back at 1366 and 390 px");
  } catch (e) {
    for (const page of pages) console.error((await page.locator(".ballot-screen").innerText().catch(() => "")).slice(0, 900));
    throw e;
  } finally {
    await Promise.all(pages.map(p => p.close()));
  }
};
