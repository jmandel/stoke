const assert = require("node:assert/strict");

// A scribe starts entering the outcome, then a second tab transfers the Task.
// Neither group has a space roster. Only the new chair can record the vote.
module.exports = async function (browser, root, filed) {
  const key = filed?.key ?? "FHIR-2", id = filed?.task.id ?? "work-fhir-2";
  const finalVersion = filed ? "4" : "3";
  const pages = [], errors = [];
  const url = root + "/browse/" + key;
  const task = root + "/fhir/Task/" + id;
  // The intake journey tests change required. The standalone handoff
  // exercises a no-change vote that closes an existing issue.
  const form = task + "/$populate?transition=" + (filed ? "resolve-change" : "resolve-no-change");
  const resolve = filed ? "Resolve: change required" : "Resolve: no change";
  const bar = page => page.locator(".iq-placement[aria-busy=false]");
  const buttonFor = (page, name) => page.locator(".iq-placement, .iq-proposal").getByRole("button", { name, exact: true });
  // Follow the same action bar, proposal card and secondary menu a user sees.
  async function action(page, name, click = true) {
    await bar(page).waitFor();
    const primary = buttonFor(page, name);
    const more = buttonFor(page, "More actions");
    await primary.or(more).first().waitFor();
    if (await primary.isVisible()) {
      if (click) await primary.click();
      return;
    }
    await more.click();
    const item = page.getByRole("menuitem", { name, exact:true });
    await item.waitFor();
    if (click) await item.click();
    else await page.keyboard.press("Escape");
  }
  async function unavailable(page, name) {
    await bar(page).waitFor();
    assert.equal(await buttonFor(page, name).count(), 0);
    const more = buttonFor(page, "More actions");
    if (await more.isVisible()) {
      await more.click();
      assert.equal(await page.getByRole("menuitem", { name, exact:true }).count(), 0);
      await page.keyboard.press("Escape");
    }
  }
  const save = page => page.getByRole("button", { name: "Save resolution", exact: true });
  const wording = filed ? "The example should include a time zone." : "The example already includes a time zone.";
  async function open(actor, width, expected) {
    const page = await browser.newPage({ viewport: { width, height: 840 } });
    pages.push(page);
    page.setDefaultTimeout(8000);
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", r => new URL(r.request().url()).origin === root ? r.continue() : r.abort());
    await page.addInitScript(id => localStorage.setItem("stoke.person", id), actor);
    const wait = page.waitForResponse(form);
    await page.goto(url);
    const result = await wait;
    assert.equal(result.status(), expected, await result.text());
    if (expected === 200) await action(page, resolve, false);
    else await unavailable(page, resolve);
    return page;
  }
  async function fill(page) {
    await action(page, resolve);
    const form = page.locator(".iq-form");
    await form.getByLabel("Resolution", { exact: true }).selectOption({ label: filed ? "Persuasive" : "Not Persuasive" });
    for (const [label,value] of Object.entries({
      "Resolution Description": wording,
      "Vote mover": "Sam Park", "Vote seconder": "Drew Vale", For: "7", Against: "1",
      Abstain: "0", "Vote Date": "2026-11-02",
    })) await form.getByLabel(label, { exact: true }).fill(value);
    assert((await form.innerText()).includes("Vote summary"));
    assert(!(await form.innerText()).includes("Jira writes"));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(await form.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    if (process.env.ROUTING_SCREEN)
      await page.screenshot({ path: process.env.ROUTING_SCREEN + "-" + page.viewportSize().width + ".png" });
  }
  async function submit(page, status, control = save(page)) {
    const wait = page.waitForResponse(task + "/$transition");
    await control.click();
    const result = await wait;
    assert.equal(result.status(), status, await result.text());
    return result;
  }
  async function loseReply(page, control) {
    let original;
    await page.route(task + "/$transition", async route => {
      const committed = await route.fetch();
      original = { status: committed.status(), body: route.request().postData(),
        key: route.request().headers()["idempotency-key"] };
      await route.fulfill({ status: 502, body: "Lost acknowledgment" });
    }, { times: 1 });
    await submit(page, 502, control);
    await page.getByText(/Could not confirm the save/).waitFor();
    assert.equal(original.status, 200);
    assert(original.key);
    const retry = await submit(page, 200, control);
    assert.equal(retry.request().headers()["idempotency-key"], original.key);
    assert.equal(retry.request().postData(), original.body);
    return retry;
  }
  try {
    const draft = await open("drew", 390, 200);
    await fill(draft);
    const next = await open("sam", 1366, 403);
    const transfer = await open("drew", 1366, 200);
    await transfer.getByRole("button", { name: "Change responsible group" }).click();
    await transfer.getByLabel("New responsible group").selectOption("Organization/oo");
    await transfer.getByRole("button", { name: "Save group", exact: true }).click();
    await action(next, resolve, false);
    await unavailable(transfer, resolve);
    await submit(draft, 412);
    const conflict = draft.locator(".iq-revision");
    await conflict.getByText("Responsible group", { exact: true }).waitFor();
    const labels = await conflict.innerText();
    assert(labels.includes("Patient Care") && labels.includes("Orders & Observations"));
    assert(await save(draft).isDisabled());
    assert.equal(await conflict.getByRole("button").count(), 0);
    assert.equal(await draft.getByLabel("Resolution Description", { exact: true }).inputValue(), wording);
    assert.equal(await draft.getByLabel("For", { exact: true }).inputValue(), "7");
    assert(await conflict.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    if (process.env.ROUTING_SCREEN)
      await draft.screenshot({ path: process.env.ROUTING_SCREEN + "-review.png" });
    await draft.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: root });
    await draft.getByRole("button", { name: "Copy answers" }).click();
    await draft.getByText("Answers copied").waitFor();
    const copied = await draft.evaluate(() => navigator.clipboard.readText());
    assert(copied.includes(wording) && copied.includes("Sam Park") && copied.includes("7-1-0"));
    await fill(next);
    await loseReply(next, save(next));
    await next.getByText(wording, { exact: true }).first().waitFor();
    await unavailable(next, resolve);
    const response = await next.request.get(task, { headers: { "x-stoke-acting-as": "sam" } });
    assert.equal(response.status(), 200);
    const verified = await response.json();
    assert.equal(verified.meta.versionId, finalVersion);
    if (filed) assert.deepEqual(verified.owner, filed.task.owner);
    else assert.equal(verified.owner.reference, "Practitioner/drew");
    assert.equal(verified.businessStatus.coding[0].code, filed ? "resolved-change-required" : "resolved-no-change");
    assert.equal(verified.status, filed ? "in-progress" : "cancelled");
    if (!filed) assert.equal(verified.executionPeriod.end, verified.lastModified);
    assert.equal(verified.identifier[0].value, key);
    assert.equal(verified.id, id);
    assert.equal(verified.extension.find(e => e.url.endsWith("/responsible-unit")).valueReference.reference, "Organization/oo");
    assert.equal(verified.extension.some(e => e.url.endsWith("/issue-space")), false);
    if (!filed) {
      // Sam chairs OO. Drew is the individual assignee after the transfer.
      // Answers belong to the action history, never the issue description.
      const act = async (page, name, fields, state) => {
        await action(page, name);
        const dialog = page.locator(".iq-form");
        for (const [label, value] of Object.entries(fields))
          await dialog.getByLabel(label, { exact: true }).first().fill(value);
        const control = dialog.getByRole("button", { name, exact: true });
        if (name === "Publish") {
          await page.locator(".iq-form-sheet .iq-flow").filter({ hasText: "Published" }).waitFor();
          assert.equal(await dialog.locator('[data-field="appliedforversion"] output').innerText(), "R7");
          if (process.env.ROUTING_SCREEN)
            await next.screenshot({ path: process.env.ROUTING_SCREEN + "-publish.png" });
        }
        const result = ["Publish", "Duplicate"].includes(name) ? await loseReply(page, control) : await submit(page, 200, control);
        const current = await result.json();
        assert.equal(current.businessStatus.coding[0].code, state);
        assert.deepEqual(current.owner, verified.owner);
        assert.deepEqual(current.identifier, verified.identifier);
        assert.deepEqual(current.note, verified.note);
        assert.equal(current.extension.find(e => e.url.endsWith("/responsible-unit")).valueReference.reference, "Organization/oo");
        assert.equal(page.url(), url);
        await dialog.waitFor({ state: "hidden" });
        return current;
      };
      await next.setViewportSize({ width: 390, height: 844 });
      const reopened = await act(next, "Reopen", {
        "Why reopen?": "A new example changed the discussion.", "Vote mover": "Sam Park",
        "Vote seconder": "Drew Vale", For: "12", Against: "0", Abstain: "1", "Vote Date": "2026-11-03",
      }, "triaged");
      assert.equal(reopened.statusReason, undefined);
      assert.equal(reopened.executionPeriod?.end, undefined);
      await action(next, resolve, false);
      if (process.env.ROUTING_SCREEN)
        await next.screenshot({ path: process.env.ROUTING_SCREEN + "-reopened.png" });
      const deferred = await act(next, "Defer", { "Resolution Description": "Assess in a future release." }, "deferred");
      assert.equal(deferred.statusReason.coding[0].code, "considered-for-future-use");
      await act(next, "Reopen", { "Why reopen?": "New evidence." }, "triaged");
      const withdrawn = await act(next, "Withdraw", { "Why withdraw?": "Submitter confirmed." }, "resolved-no-change");
      assert.equal(withdrawn.statusReason.coding[0].code, "retracted");
      await act(next, "Reopen", { "Why reopen?": "Possible duplicate." }, "triaged");
      const linked = await act(next, "Duplicate", { "Duplicate of": "GEN-1", Note: "Same problem." }, "duplicate");
      assert.equal(linked.statusReason.coding[0].code, "duplicate");
      assert(JSON.stringify(linked.extension).includes("Task/general-1"));
      const separated = await act(next, "Reopen", { "Why reopen?": "Separate concerns." }, "triaged");
      assert(!JSON.stringify(separated.extension).includes("Task/general-1"));
      const propose = async (name, code, state, rationale) => {
        await action(next, name);
        const dialog = next.locator(".iq-form");
        const choice = dialog.getByLabel("Proposed disposition", { exact: true });
        if (name === "Edit proposal")
          assert.equal(await choice.locator("option:checked").innerText(), "Persuasive");
        await choice.selectOption({ label: "Persuasive" });
        await dialog.getByLabel("Rationale", { exact: true }).fill(rationale);
        assert.equal(await dialog.locator('[data-field="votefor"]').count(), 0);
        assert.equal(await dialog.getByLabel("For", { exact: true }).count(), 0);
        assert(await next.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        const save = dialog.getByRole("button", { name: "Save proposal", exact: true });
        if (process.env.ROUTING_SCREEN)
          await next.screenshot({ path: process.env.ROUTING_SCREEN + "-proposal-" + state + ".png" });
        const response = name === "Edit proposal" ? await submit(next, 200, save) : await loseReply(next, save);
        const operation = response.request().postDataJSON().parameter.find(p => p.name === "transition");
        assert.equal(operation.valueCode, code);
        const proposed = await response.json();
        assert.equal(proposed.businessStatus.coding[0].code, state);
        assert.equal(proposed.statusReason.coding[0].code, "persuasive");
        assert.equal(proposed.executionPeriod?.end, undefined);
        assert.deepEqual(proposed.owner, verified.owner);
        await dialog.waitFor({ state: "hidden" });
        const details = next.locator('[data-disposition="proposed"]');
        await details.getByText(rationale, { exact: true }).waitFor();
        assert.equal(await details.getByLabel("Work group vote").count(), 0);
        await buttonFor(next, "Edit proposal").waitFor();
        await unavailable(next, "Propose disposition");
        await unavailable(next, "Apply");
      };
      await propose("Propose disposition", "propose", "triaged", "Please consider an example.");
      await act(next, "Request input", { "What input is needed, from whom?": "Drew, does this affect R6?" }, "waiting-for-input");
      await buttonFor(transfer, "Provide requested information").waitFor();
      await unavailable(transfer, "Back to Submitted");
      await propose("Edit proposal", "propose-waiting", "waiting-for-input", "Consider a time zone example.");
      await unavailable(transfer, "Edit proposal");
      await act(transfer, "Provide requested information", { "The information": "Yes, it does." }, "triaged");
      await buttonFor(next, "Resolve: change required").click();
      const dialog = next.locator(".iq-form");
      assert.equal(await dialog.getByLabel("For", { exact: true }).inputValue(), "");
      assert.equal(await dialog.getByLabel("Resolution Description", { exact: true }).inputValue(), "Consider a time zone example.");
      assert.equal(await dialog.getByLabel("Resolution", { exact: true }).locator("option:checked").innerText(), "Persuasive");
      for (const [label, value] of Object.entries({
        "Resolution Description": "Add the new R6 example.", "Vote mover": "Drew Vale",
        "Vote seconder": "Sam Park", For: "9", Against: "1", Abstain: "0", "Vote Date": "2026-11-04",
      })) await dialog.getByLabel(label, { exact: true }).fill(value);
      const second = await (await submit(next, 200)).json();
      assert.equal(second.meta.versionId, "15");
      assert.equal(second.businessStatus.coding[0].code, "resolved-change-required");
      assert.equal(second.statusReason.coding[0].code, "persuasive");
      await next.getByText("Add the new R6 example.", { exact: true }).first().waitFor();
      await action(next, "Reopen", false);
      const applied = await act(next, "Apply", { "Applied for Version": "R6", "Where (commit, page)": "Added example." }, "applied");
      assert.equal(applied.executionPeriod.end, applied.lastModified);
      await buttonFor(next, "Publish").waitFor();
      await unavailable(transfer, "Publish");
      const undone = await act(next, "Back to change required", { "What is still to do?": "Retarget R7." }, "resolved-change-required");
      assert.deepEqual(undone.executionPeriod, second.executionPeriod);
      const revised = await act(next, "Apply", { "Applied for Version": "R7", "Where (commit, page)": "Updated example." }, "applied");
      const published = await act(next, "Publish", { Note: "Released R7." }, "published");
      assert.equal(published.meta.versionId, "19");
      assert.deepEqual(published.executionPeriod, revised.executionPeriod);
      assert.deepEqual(published.statusReason, second.statusReason);
      await unavailable(next, "Apply");
      await action(next, "Correct disposition");
      await dialog.getByLabel("Corrected disposition", { exact: true }).selectOption({ label: "Persuasive with Modification" });
      await dialog.getByLabel("Reason for correction", { exact: true }).fill("Minutes record a modification.");
      if (process.env.ROUTING_SCREEN)
        await next.screenshot({ path: process.env.ROUTING_SCREEN + "-correction.png" });
      const corrected = await (await loseReply(next, dialog.getByRole("button", { name: "Save correction", exact: true }))).json();
      assert.equal(corrected.meta.versionId, "20");
      assert.equal(corrected.statusReason.coding[0].code, "persuasive-with-modification");
      assert.deepEqual(corrected.executionPeriod, published.executionPeriod);
      await dialog.waitFor({ state: "hidden" });
      const detail = next.locator('[data-disposition="recorded"]');
      await detail.getByText("Persuasive with Modification", { exact: true }).waitFor();
      assert.equal(await detail.getByLabel("Work group vote").count(), 0);
      const notes = next.locator(".iq-notes");
      await notes.getByRole("button", { name: "History", exact: true }).click();
      for (const [version, answer] of [[3, "7-1-0"], [4, "12-0-1"], [5, "Assess in a future release."],
          [6, "New evidence."], [7, "Submitter confirmed."], [8, "Possible duplicate."], [9, "Same problem."],
          [10, "Separate concerns."], [11, "Please consider an example."],
          [12, "Drew, does this affect R6?"], [13, "Consider a time zone example."], [14, "Yes, it does."],
          [15, "9-1-0"], [16, "Added example."], [17, "Retarget R7."], [18, "Updated example."], [19, "Released R7."],
          [20, "Minutes record a modification."]]) {
        const summary = notes.locator("summary").filter({ hasText: "v" + version + " ·" });
        await summary.click();
        const answers = summary.locator("..").locator("details");
        await answers.locator("summary").click();
        assert((await answers.innerText()).includes(answer));
        if (version === 4) {
          const detail = await summary.locator("..").innerText();
          assert.match(detail, /Status\s*Resolved - No Change.*Triaged/);
          assert.match(detail, /Resolution\s*Not Persuasive.*Cleared/);
          await answers.evaluate(el => el.scrollIntoView({ block: "center" }));
          if (process.env.ROUTING_SCREEN)
            await next.screenshot({ path: process.env.ROUTING_SCREEN + "-reopen-history.png" });
        }
        await summary.click();
      }
      console.log("Verified deferral, withdrawal, duplicate and reopen, proposals, assignee input, replacement vote, Apply, Publish and correction with 18 separate history records.");
    }
    assert.deepEqual(errors, []);
    console.log("Verified stale draft retention after transfer, live chair change and exactly one resolution across a lost reply.");
    return verified;
  } catch (e) {
    for (const page of pages) console.error((await page.locator("body").innerText()).slice(-1400));
    throw e;
  } finally {
    await Promise.all(pages.map(p => p.close()));
  }
};
