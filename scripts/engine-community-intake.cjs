// bash scripts/engine-check.sh --workspace --community-intake
// Runs only inside the synthetic protected-tracker workspace.
const assert = require("node:assert/strict");

module.exports = async function (browser, root) {
  const pages = [], errors = [];
  const tracker = "Basic/tracker-fhir";
  const create = root + "/fhir/Task/$create";
  const populate = r => new URL(r.url()).pathname === "/fhir/Task/$populate";
  const launch = root + "/issues/new?tracker=FHIR";
  const actor = "drew";
  async function open(id, width) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: width < 500, serviceWorkers: "block" });
    pages.push(page);
    page.setDefaultTimeout(10000);
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === root ? route.continue() : route.abort());
    await page.addInitScript(id => localStorage.setItem("stoke.person", id), id);
    return page;
  }
  async function read(id, path, status = 200) {
    const result = await fetch(root + "/fhir/" + path, {
      headers: { "x-stoke-acting-as": id }, redirect: "error",
    });
    assert.equal(result.status, status, id + " " + path);
    return result.json();
  }
  const counter = async () => (await read(actor, tracker)).extension.find(x => x.url.endsWith("/tracker-counter")).valueInteger;
  async function fit(page, label) {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), label + " overflows");
    if (process.env.ROUTING_SCREEN)
      await page.screenshot({ path: process.env.ROUTING_SCREEN + "-" + page.viewportSize().width + "-" + label + ".png" });
  }
  async function restricted() {
    await read("guest", tracker, 404);
    await read(actor, "Basic/intake", 404);
    await read("sam", tracker);
    const reader = await open("sam", 1366);
    const [denied] = await Promise.all([reader.waitForResponse(populate), reader.goto(launch)]);
    assert.equal(denied.status(), 403);
    await reader.locator(".iq-create [role=alert]").waitFor();
    assert.equal(await reader.locator(".iq-create form").count(), 0);
    const guest = await open("guest", 390);
    await guest.goto(launch);
    await guest.getByText("The requested tracker is unavailable for issue creation.").waitFor();
    assert.equal(await guest.locator(".iq-create form").count(), 0);
  }
  async function triage(reporter, task, key, accept) {
    const path = "Task/" + task.id;
    const route = root + "/t/FHIR";
    const link = reporter.locator(".iq-responsible").getByRole("link", { name: "No responsible group" });
    const queue = new URL(await link.getAttribute("href"), root);
    assert.equal(queue.pathname, "/t/FHIR");
    assert.match(queue.searchParams.get("q"), /triage = true AND done = false/);
    await link.click();
    await reporter.waitForURL(queue.href);
    const row = 'tr[data-key="' + key + '"]';
    await reporter.locator(row).waitFor();

    // Sam cannot file but can make the first assignment as a verified chair.
    const chair = await open("sam", reporter.viewportSize().width);
    await chair.goto(route);
    const nav = chair.getByRole("navigation", { name: "Tracker queues" });
    const tab = name => nav.getByRole("link", { name, exact: true });
    await chair.locator('tr[data-key="FHIR-1"]').waitFor(); // Open legacy issue in the same tracker.
    await tab("No responsible group").click();
    await chair.waitForURL(queue.href);
    await chair.locator(row).waitFor();
    await chair.reload();
    await chair.locator(row).waitFor();
    assert.equal(await chair.locator("tr[data-key]").count(), 1);
    await fit(chair, "triage");
    await chair.locator(row + ' [data-col="summary"]').click();
    const preview = chair.locator(".iq-preview");
    const endpoint = root + "/fhir/" + path + "/$transition";
    let control;
    if (accept) {
      await preview.getByRole("button", { name: "Triage", exact: true }).click();
      const form = chair.locator("form.iq-form");
      const group = form.getByRole("combobox", { name: "Responsible group" });
      await group.waitFor();
      // Sam chairs OO. The default triage policy only permits that destination.
      assert.deepEqual(await group.locator("option").allTextContents(), ["Select…", "Orders & Observations"]);
      await group.selectOption("Organization/oo");
      await fit(chair, "first-assignment");
      control = form.getByRole("button", { name: "Triage", exact: true });
    } else {
      await preview.getByRole("button", { name: "Change responsible group" }).click();
      await preview.getByRole("combobox", { name: "New responsible group" }).selectOption("Organization/pc");
      control = preview.getByRole("button", { name: "Save group" });
    }
    const [save] = await Promise.all([chair.waitForResponse(endpoint), control.click()]);
    assert.equal(save.status(), 200, await save.text());
    const request = save.request(), headers = request.headers();
    assert.equal(headers["x-stoke-acting-as"], "sam");
    assert.equal(headers["if-match"], 'W/"1"');
    assert(headers["idempotency-key"]);
    const updated = await save.json();
    assert.equal(updated.meta.versionId, "2");
    for (const field of ["id", "identifier", "requester", "owner", "description", "note"])
      assert.deepEqual(updated[field], task[field]);
    if (accept) {
      assert.equal(updated.businessStatus.coding[0].code, "triaged");
    } else {
      assert.equal(updated.status, task.status);
      assert.deepEqual(updated.businessStatus, task.businessStatus);
    }
    assert.deepEqual(updated.extension.filter(e => e.url.endsWith("/responsible-unit")).map(e => e.valueReference.reference), [accept ? "Organization/oo" : "Organization/pc"]);
    await preview.locator('.iq-responsible a[href="/s/' + (accept ? "OO" : "PC") + '"]').waitFor();
    await preview.getByRole("button", { name: /No individual assignee/ }).waitFor();
    await fit(chair, "assigned");

    // An old form with a fresh operation key cannot commit a second transition.
    const stale = await chair.request.post(endpoint, {
      headers: { "content-type": "application/fhir+json", "x-stoke-acting-as": "sam",
        "if-match": headers["if-match"], "idempotency-key": "stale-" + key },
      data: request.postData(),
    });
    assert.equal(stale.status(), 412, await stale.text());
    for (const id of [actor, "sam"]) assert.deepEqual(await read(id, path), updated);
    await read("guest", path, 404);
    const responses = await read(actor, "QuestionnaireResponse?subject=" + path);
    assert.deepEqual(responses.entry.map(e => e.resource.author.reference).sort(), ["Practitioner/drew", "Practitioner/sam"]);

    if (accept) {
      const qr = responses.entry.find(e => e.resource.author.reference === "Practitioner/sam").resource;
      assert.deepEqual(qr.item.find(i => i.linkId === "responsible-unit").answer, [{ valueReference: { reference: "Organization/oo" } }]);
    }
    if (chair.viewportSize().width < 500) await chair.goBack();
    else await preview.getByRole("button", { name: "Back to results" }).click();
    await chair.waitForURL(queue.href);
    for (const page of [chair, reporter]) {
      await page.getByText("No open issues match this group filter").waitFor();
      assert.equal(await page.locator("tr[data-key]").count(), 0);
    }
    await tab("Open issues").click();
    await chair.waitForURL(route);
    await chair.locator(row).waitFor();
  }
  async function verifyJourney(task, key, resolved) {
    const path = "Task/" + task.id;
    const people = ["drew", "sam", "drew", "sam"].map(id => "Practitioner/" + id);
    const unit = r => r.extension.find(e => e.url.endsWith("/responsible-unit"))?.valueReference.reference;
    const units = [undefined, "Organization/pc", "Organization/oo", "Organization/oo"];
    const history = await read(actor, path + "/_history");
    assert.equal(history.total, 4);
    const versions = history.entry.map(e => e.resource).reverse();
    assert.deepEqual(versions[0], task);
    assert.deepEqual(versions[3], resolved);
    assert.deepEqual(versions.map(unit), units);
    const proofs = await read(actor, "Provenance?target=" + path);
    const answers = await read(actor, "QuestionnaireResponse?subject=" + path);
    assert.equal(proofs.total, 4);
    assert.equal(answers.total, 4);
    const remaining = new Map(answers.entry.map(({resource:r}) => ["QuestionnaireResponse/" + r.id + "/_history/1", r]));
    for (const [i, r] of versions.entries()) {
      assert.equal(r.meta.versionId, String(i + 1));
      for (const field of ["id", "identifier", "requester", "owner", "description"])
        assert.deepEqual(r[field], task[field], field);
      assert.equal(r.extension.find(e => e.url.endsWith("/issue-tracker")).valueReference.reference, tracker);
      assert(!r.groupIdentifier && !r.extension.some(e => e.url.endsWith("/issue-space")));
      const version = path + "/_history/" + (i + 1);
      const proof = proofs.entry.find(({resource:p}) => p.target.some(t => t.reference === version))?.resource;
      assert.equal(proof?.agent[0].who.reference, people[i], "actor for " + version);
      const source = proof.entity.find(e => e.role === "source").what.reference;
      assert.equal(remaining.get(source)?.author.reference, people[i]);
      assert(remaining.delete(source));
      await read("guest", version, 404);
      await read("guest", source, 404);
      await read("guest", "Provenance/" + proof.id, 404);
    }
    assert.deepEqual(await read("sam", path), resolved);
    await read("guest", path, 404);
    const page = await open("drew", 390);
    await page.goto(root + "/browse/" + key);
    await page.locator(".iq-detail .iq-responsible a[href='/s/OO']").waitFor();
    await page.getByText("The example should include a time zone.", { exact: true }).first().waitFor();
    await fit(page, "resolved");
    const notes = page.locator(".iq-notes");
    await notes.getByRole("button", { name: "History", exact: true }).click();
    await page.waitForURL(url => url.searchParams.get("tab") === "history");
    await page.reload();
    for (const [i, ref] of people.entries()) {
      const summary = notes.locator("summary").filter({ hasText: "v" + (i + 1) + " ·" });
      await summary.waitFor();
      assert.match(await summary.innerText(), ref.endsWith("drew") ? /Drew Vale/ : /Sam Park/);
      if (i === 2) {
        await summary.click();
        const change = summary.locator("..");
        await change.getByText("Responsible group", { exact: true }).waitFor();
        assert.match(await change.innerText(), /Patient Care.*Orders & Observations/s);
        await fit(page, "history");
      }
    }
    await notes.getByRole("button", { name: "Discussion", exact: true }).click();
    const comment = "Please link the replacement example after the change.";
    await notes.getByLabel("Add a comment", { exact: true }).fill(comment);
    const endpoint = root + "/fhir/Communication";
    const post = notes.getByRole("button", { name: "Post comment", exact: true });
    let committed, receipt;
    await page.route(endpoint, async route => {
      if (route.request().method() !== "POST") return route.fallback();
      receipt = route.request().headers()["idempotency-key"];
      const result = await route.fetch({ maxRedirects: 0 });
      assert.equal(result.status(), 201);
      committed = await result.json();
      await route.fulfill({status:502, body:"Lost reply"});
    }, { times:1 });
    await post.click();
    await post.waitFor();
    await notes.getByRole("alert").waitFor();
    assert(receipt);
    const [posted] = await Promise.all([
      page.waitForResponse(r => r.request().method() === "POST" && r.url() === root + "/fhir/Communication"),
      notes.getByRole("button", { name: "Post comment", exact: true }).click()
    ]);
    assert(posted.ok(), await posted.text());
    const record = await posted.json();
    assert.equal(posted.request().headers()["idempotency-key"], receipt);
    assert.deepEqual(record, committed);
    assert.equal(record.partOf[0].reference, path);
    assert.equal(record.sender.reference, "Practitioner/drew");
    await read("guest", "Communication/" + record.id, 404);
    assert.deepEqual(await read("sam", "Communication/" + record.id), record);
    await notes.getByText(comment, {exact:true}).first().waitFor();
    const thread = notes.locator('[id="comment-' + record.id + '"]');
    await thread.getByRole("button", {name:"Edit",exact:true}).click();
    const revised = "Please link the replacement example and the new guidance.";
    await thread.getByLabel("Edit comment").fill(revised);
    await thread.getByRole("button",{name:"Save edit"}).click();
    await thread.getByText(revised,{exact:true}).waitFor();
    await thread.getByRole("button",{name:"Edited"}).click();
    await thread.locator(".iq-comment-log").getByText(comment,{exact:true}).waitFor();
    const updated = await read("sam", "Communication/" + record.id);
    assert.equal(updated.meta.versionId, "2");
    assert.equal(updated.sent, record.sent);
    await read("guest","Communication/" + record.id + "/_history/1",404);
    await fit(page, "discussion");
  }
  async function edit(task, key, width) {
    const page = await open(actor, width);
    const endpoint = root + "/fhir/Task/" + task.id + "/$transition";
    const url = root + "/browse/" + key;
    const openEditor = async p => {
      await p.goto(url);
      await p.getByRole("button", { name: "Edit", exact: true }).click();
      await p.getByLabel("Summary", { exact: true }).waitFor();
    };
    const stale = await open(actor, width);
    await openEditor(stale);
    await stale.getByLabel("Summary", { exact: true }).fill("A different draft");
    await openEditor(page);
    const summary = "Date precision for time zones " + width;
    await page.getByLabel("Summary", { exact: true }).fill(summary);
    await page.getByLabel("Assignee", { exact: true }).fill("sam");
    await page.getByLabel("Labels", { exact: true }).fill("precision\nexamples");
    await fit(page, "edit");
    let sent;
    await page.route(endpoint, async route => {
      const response = await route.fetch();
      sent = route.request();
      assert.equal(response.status(), 200, await response.text());
      await route.fulfill({status:502, body:"Reply lost after commit"});
    }, {times:1});
    const button = (p, name) => p.getByRole("button", { name, exact:true });
    const [lost] = await Promise.all([page.waitForResponse(endpoint), button(page, "Save").click()]);
    assert.equal(lost.status(), 502);
    const [replay] = await Promise.all([page.waitForResponse(endpoint), button(page,"Retry save").click()]);
    assert.equal(replay.status(), 200);
    assert.equal(replay.request().postData(), sent.postData());
    assert.equal(replay.request().headers()["idempotency-key"], sent.headers()["idempotency-key"]);
    assert.equal(sent.headers()["if-match"], 'W/"2"');
    await page.locator(".iq-detail h1").filter({hasText:summary}).waitFor();
    const updated = await read(actor, "Task/" + task.id);
    assert.equal(updated.meta.versionId, "3");
    assert.equal(updated.owner.reference, "Practitioner/sam");
    assert.equal(updated.description, summary);
    assert.deepEqual(updated.note, task.note);
    assert.deepEqual(updated.extension.filter(e=>e.url.endsWith("/label")).map(e=>e.valueCoding.code), ["precision","examples"]);
    assert.equal(updated.extension.find(e=>e.url.endsWith("/responsible-unit")).valueReference.reference, "Organization/oo");
    const review = button(stale, "Review latest");
    if (!await review.isVisible()) await button(stale,"Save").click();
    await stale.getByText(/This issue changed/).first().waitFor();
    assert.equal(await stale.getByLabel("Summary", {exact:true}).inputValue(), "A different draft");
    assert.deepEqual(await read("sam", "Task/" + task.id), updated);
    await page.reload();
    await page.locator(".iq-detail h1").filter({hasText:summary}).waitFor();
    await review.click();
    const conflict = stale.getByRole("group", {name:"Summary conflict"});
    await conflict.waitFor();
    assert((await conflict.innerText()).includes(summary));
    assert(await button(stale, "Save").isDisabled());
    assert.equal(await stale.getByLabel("Assignee", {exact:true}).inputValue(), "sam");
    assert.equal(await stale.getByRole("textbox", {name:"Labels", exact:true}).inputValue(), "precision\nexamples");
    await fit(stale, "edit-review");
    const keep = width === 390;
    await button(conflict, keep ? "Keep mine" : "Use latest").click();
    const chosen = keep ? "A different draft" : summary;
    assert.equal(await stale.getByLabel("Summary", {exact:true}).inputValue(), chosen);
    assert.deepEqual(await read(actor, "Task/" + task.id), updated);
    await stale.getByRole("textbox", {name:"Description", exact:true}).fill("Please include a UTC example.");
    const [saved] = await Promise.all([stale.waitForResponse(endpoint), button(stale,"Save").click()]);
    assert.equal(saved.status(), 200, await saved.text());
    assert.equal(saved.request().headers()["if-match"], 'W/"3"');
    const final = await read(actor, "Task/" + task.id);
    assert.equal(final.meta.versionId, "4");
    assert.equal(final.description, chosen);
    assert.equal(final.note[0].text, "Please include a UTC example.");
    assert.deepEqual(final.owner, updated.owner);
    assert.deepEqual(final.businessStatus, updated.businessStatus);
    await Promise.all([page.close(),stale.close()]);
    console.log("Verified scoped edit, lost reply and competing draft at " + width);
  }
  async function file(width, loseReply) {
    const page = await open(actor, width);
    const before = await counter();
    const summary = "Clarify date precision on example " + width;
    const detail = "Show whether a time zone is required.";
    await page.goto(root + "/t/FHIR");
    const link = page.getByRole("link", { name: "New issue", exact: true });
    await link.waitFor();
    assert.equal(new URL(await link.getAttribute("href"), root).href, launch);
    const [loaded] = await Promise.all([page.waitForResponse(populate), link.click()]);
    await page.waitForURL(launch);
    assert.equal(loaded.status(), 200, await loaded.text());
    assert.equal(loaded.request().headers()["x-stoke-acting-as"], actor);
    const q = (await loaded.json()).parameter.find(p => p.name === "questionnaire").resource;
    assert.match(q.url, /\/community-create$/);
    assert(q.version);
    assert.doesNotMatch(JSON.stringify(q), /"workgroup"|"space"|"responsibleUnit"/i);
    const form = page.locator("form.iq-form");
    const title = form.locator('[data-field="summary"] input');
    const board = page.locator(".iq-create").getByRole("combobox", { name: "Tracker", exact: true });
    await title.fill(summary);
    assert.equal(await board.inputValue(), "FHIR");
    await form.locator('[data-field="specification"] input').fill("FHIR-core");
    await form.locator('[data-field="description"] textarea').fill(detail);
    await fit(page, "filled");
    assert(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    let original;
    if (loseReply) {
      await page.route(create, async route => {
        // Forward the real write. Only replace the response to the browser.
        const committed = await route.fetch({ maxRedirects: 0 });
        original = { key: route.request().headers()["idempotency-key"], body: route.request().postData(),
          status: committed.status(), reply: await committed.text() };
        await route.fulfill({ status: 502, body: "Lost reply" });
      }, { times: 1 });
    }
    const submit = async name => {
      const [response] = await Promise.all([page.waitForResponse(create),
        form.getByRole("button", { name, exact: true }).click()]);
      assert.equal(response.request().headers()["x-stoke-acting-as"], actor);
      return response;
    };
    let response = await submit("Create issue");
    if (loseReply) {
      assert.equal(response.status(), 502);
      assert.equal(original.status, 200, original.reply);
      assert(original.key);
      const retry = form.getByRole("button", { name: "Retry creation" });
      await retry.waitFor();
      // Check before click() can scroll an off-screen control into view.
      await page.waitForFunction(() => document.activeElement?.textContent === "Retry creation");
      for (const item of [retry, form.getByRole("alert")]) {
        const box = await item.boundingBox();
        assert(box && box.y >= 0 && box.y + box.height <= page.viewportSize().height,
          "Retry action and explanation must both be in view");
      }
      assert.equal(await title.inputValue(), summary);
      assert(await title.isDisabled() && await board.isDisabled());
      assert.equal(await counter(), before + 1);
      await fit(page, "retry");
      response = await submit("Retry creation");
      assert.equal(response.request().headers()["idempotency-key"], original.key);
      assert.equal(response.request().postData(), original.body);
      assert.deepEqual(await response.json(), JSON.parse(original.reply));
    }
    assert.equal(response.status(), 200, await response.text());
    const request = response.request().postDataJSON();
    assert.equal(request.resourceType, "Parameters");
    assert.equal(request.parameter.find(p => p.name === "tracker").valueString, "FHIR");
    assert(!request.parameter.some(p => p.name === "space"));
    const bundle = await response.json();
    assert.equal(bundle.resourceType, "Bundle");
    assert.equal(bundle.type, "transaction-response");
    const resource = type => bundle.entry.find(e => e.resource?.resourceType === type).resource;
    const task = resource("Task"), answers = resource("QuestionnaireResponse"), proof = resource("Provenance");
    const key = "FHIR-" + (before + 1);
    assert.equal(task.identifier.find(i => i.system.endsWith("/issue-key")).value, key);
    assert.equal(task.requester.reference, "Practitioner/drew");
    assert.equal(task.description, summary);
    assert.equal(task.note[0].text, detail);
    assert.equal(task.meta.versionId, "1");
    assert.equal(task.status, "requested");
    assert.equal(task.owner, undefined);
    assert.equal(task.groupIdentifier, undefined);
    assert.deepEqual(task.extension.filter(e => e.url.endsWith("/issue-tracker")).map(e => e.valueReference.reference), [tracker]);
    assert.doesNotMatch(JSON.stringify(task), /\/(issue-space|responsible-unit)"|"workgroup"|"Group\//i);
    assert.equal(answers.questionnaire, q.url + "|" + q.version);
    assert.equal(answers.subject.reference, "Task/" + task.id);
    assert.equal(answers.author.reference, "Practitioner/drew");
    assert.equal(proof.agent[0].who.reference, "Practitioner/drew");
    const pinned = record => record.resourceType + "/" + record.id + "/_history/1";
    assert.deepEqual(proof.target.map(t => t.reference).sort(), [pinned(task), pinned(answers)].sort());
    assert.equal(proof.entity.find(e => e.role === "source").what.reference, pinned(answers));
    for (const record of [task, answers, proof]) {
      const path = record.resourceType + "/" + record.id;
      assert.equal(record.meta.versionId, "1");
      assert.deepEqual(await read("sam", path), record);
      await read("guest", path, 404);
    }
    for (const [record, field] of [[answers, "subject"], [proof, "target"]]) {
      const matches = await read(actor, record.resourceType + "?" + field + "=Task/" + task.id);
      assert.equal(matches.total, 1);
      assert.equal(matches.entry[0].resource.id, record.id);
    }
    assert.equal(await counter(), before + 1);
    const listed = await read(actor, "Task?tracker=" + tracker);
    assert.equal(listed.total, before + 1);
    await page.waitForURL(root + "/browse/" + key);
    const checkDetail = async () => {
      await page.locator(".iq-detail h1").filter({ hasText: summary }).waitFor();
      await page.locator(".iq-detail .iq-responsible").getByText("No responsible group").waitFor();
    };
    await checkDetail();
    await fit(page, "created");
    await page.reload();
    await checkDetail();
    await triage(page, task, key, !loseReply);
    if (!loseReply) await edit(task, key, width);
    if (loseReply) {
      const resolved = await require("./engine-community-decision.cjs")(browser, root, { task, key });
      await verifyJourney(task, key, resolved);
    }
  }
  try {
    await restricted();
    await file(1366, false);
    await file(390, false);
    await file(390, true);
    assert.equal(await counter(), 5);
    assert.deepEqual(errors, []);
    console.log("Verified restricted filing, lost reply, assignment during triage, separate chair assignment, stale rejection, queue refresh and Back at 1366 and 390 px. Verified decision history and comment replay and edit at 390 px.");
  } catch (error) {
    for (const page of pages) console.error((await page.locator("body").innerText()).slice(-900));
    throw error;
  } finally {
    await Promise.all(pages.map(page => page.close()));
  }
};
