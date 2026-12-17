const assert = require("node:assert/strict");

// The editor is still open on the draft made after the discard rehearsal.
module.exports = async function wikiAgent(page, root, published) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const endpoint = root + "/auth/agent-tokens";
  const url = root + "/fhir/Composition/" + published.id;
  const draft = url + "-draft";
  const scope = "draft:" + published.id;
  const actor = await page.evaluate(() => localStorage.getItem("stoke.person"));
  assert(actor);
  const dialog = page.getByRole("dialog", { name: "Agent instructions" });
  // Keep the real grant entirely inside the test, off the system clipboard.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async text => { window.agentPrompt = text; } },
    });
  });
  const revoke = async id => {
    const revoked = await fetch(endpoint + "/" + id + "/revoke", {
      method: "POST", headers: { "x-stoke-acting-as": actor }, redirect: "error",
    });
    assert.equal(revoked.status, 200);
  };
  const copy = async requested => {
    await page.evaluate(() => { delete window.agentPrompt; });
    await dialog.getByLabel("Access").selectOption(requested);
    const created = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Create token & copy" }).click();
    const response = await created;
    assert.equal(response.status(), 201);
    const token = await response.json();
    assert.equal(token.scope, requested);
    assert.equal(token.owner, actor);
    assert(token.token);
    await dialog.waitFor({ state: "hidden" });
    return token;
  };
  let grant;
  try {
    await page.getByRole("button", { name: "Agent", exact: true }).click();
    const access = dialog.getByLabel("Access");
    if (process.argv.includes("--mixed")) {
      assert.deepEqual(await access.locator("option").evaluateAll(options => options.map(o => o.value)), ["", scope, "all-issues", "account"]);
      assert.equal(await access.inputValue(), "");
      await access.selectOption("account");
      await dialog.getByText("Read the instructions").click();
      const preview = await dialog.locator("pre").innerText();
      assert(preview.includes("POST " + url + "/$edit-draft"));
      assert(!preview.includes("$publish"));
      await dialog.getByText("Read the instructions").click();
      const account = await copy("account");
      try {
        const prompt = await page.evaluate(() => window.agentPrompt);
        assert(prompt.includes(account.token) && prompt.includes("POST " + url + "/$edit-draft"));
        const read = await fetch(url + "/$edit-draft", {
          headers: { authorization: "Bearer " + account.token }, redirect: "error",
        });
        assert.equal(read.status, 200);
        assert.equal((await read.json()).resourceType, "Parameters");
      } finally {
        await revoke(account.id);
      }
      await page.getByRole("button", { name: "Agent", exact: true }).click();
      assert.equal(await access.inputValue(), "");
    }
    grant = await copy(scope);
    const prompt = await page.evaluate(() => window.agentPrompt);
    assert(prompt.includes(grant.token), "The dialog must copy the grant");
    for (const fragment of process.argv.includes("--mixed") ? ["shared draft", "GET " + url + "/$edit-draft", "POST " + url + "/$edit-draft", "GET " + draft] : ["shared draft", "If-Match", "GET " + draft, "PUT " + draft])
      assert(prompt.includes(fragment), "Missing instruction " + fragment);
    assert(!prompt.includes("$publish"));

    const call = (path, method = "GET", headers = {}, body) => fetch(path, {
      method, headers: { authorization: "Bearer " + grant.token, ...headers },
      body: JSON.stringify(body), redirect: "error",
    });
    const tag = d => 'W/"' + d.meta.versionId + '"';
    const read = async (path = draft) => {
      const r = await call(path);
      assert.equal(r.status, 200);
      return r.json();
    };
    const human = "Confirm the examples with the chair.";
    const agent = "Review feedback from the drafting group.";
    const followUp = "Return with an update in June.";
    const proposed = (d, text = agent) => {
      const body = structuredClone(d);
      const part = body.section.flatMap(s => s.extension ?? []).find(e => e.valueMarkdown?.includes("Decision summary:"));
      assert(part);
      part.valueMarkdown = part.valueMarkdown.replace("Decision summary:", "Decision summary: " + text);
      return call(draft, "PUT", { "content-type": "application/fhir+json", "if-match": tag(d) }, body);
    };
    const lines = page.locator(".folio-canvas .cm-line");
    const type = async text => {
      await lines.filter({ hasText: "Follow-up owner:" }).first().click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" " + text);
    };
    const saved = () => page.waitForResponse(r => r.url() === draft && r.request().method() === "PUT" && r.ok());
    const verify = (d, ...texts) => {
      const markdown = d.section.flatMap(s => s.extension ?? []).map(e => e.valueMarkdown).join("\n");
      for (const text of texts) assert.equal(markdown.split(text).length, 2, "Expected exactly once: " + text);
      assert.deepEqual(d.section.slice(1), published.section.slice(1));
    };

    const initial = await read();
    const checkpoint = saved();
    await type(human);
    await checkpoint;
    const stale = await proposed(initial);
    assert([409, 412].includes(stale.status), "Expected a conflict on the old version, got " + stale.status);
    const fresh = await read();
    verify(fresh, human);
    const committed = await proposed(fresh);
    assert.equal(committed.status, 200);
    const merged = await read();
    verify(merged, human, agent);
    // The bearer belongs to the same user. Observe its edit before any
    // further browser action could force the client to refresh.
    await lines.filter({ hasText: agent }).first().waitFor();
    // Let a second agent change win the race with a real browser save.
    // The browser must rebase the unsaved human text and retry safely.
    const second = "Add the committee report.";
    let concurrent;
    const conflict = page.waitForResponse(r =>
      r.url() === draft && r.request().method() === "PUT" && [409, 412].includes(r.status())
    );
    await page.route(draft, async route => {
      assert.equal(route.request().method(), "PUT");
      assert.equal(route.request().headers()["if-match"], tag(merged));
      const response = await proposed(merged, second);
      assert.equal(response.status, 200);
      concurrent = await response.json();
      await route.continue();
    }, { times: 1 });
    const next = saved();
    await type(followUp);
    const [, retry] = await Promise.all([conflict, next]);
    assert.notEqual(tag(concurrent), tag(merged));
    assert.equal(retry.request().headers()["if-match"], tag(concurrent));
    const final = await read();
    verify(final, human, agent, followUp, second);
    await lines.filter({ hasText: second }).first().waitFor();
    // Require the real version even for forbidden operations so a conflict
    // cannot stand in for the permission check.
    assert.equal((await call(draft, "DELETE", { "if-match": tag(final) })).status, 403);
    const other = structuredClone(final);
    other.id = "meeting-notes-draft";
    other.extension.find(e => e.url.endsWith("/draft-of")).valueReference.reference = "Composition/meeting-notes";
    const wrongPage = await call(root + "/fhir/Composition/" + other.id, "PUT", {
      "content-type": "application/fhir+json", "if-match": 'W/"0"',
    }, other);
    assert.equal(wrongPage.status, 403);
    const denied = await call(url + "/$publish", "POST", {
      "if-match": tag(final), "x-stoke-page-version": published.meta.versionId,
    });
    assert.equal(denied.status, 403);
    assert.deepEqual(await read(url), published);
    assert.deepEqual(await read(), final);

    // Read public evidence separately. The grant is for one draft only.
    const evidence = await fetch(root + "/fhir/Provenance?target=Composition/" + final.id, { redirect: "error" });
    assert.equal(evidence.status, 200);
    const proofs = (await evidence.json()).entry.map(e => e.resource);
    const byAgent = proofs.filter(p => p.agent.some(a => a.who.reference === "Device/" + grant.device));
    const versions = [merged, concurrent].map(d => "Composition/" + d.id + "/_history/" + d.meta.versionId);
    assert.deepEqual(byAgent.map(p => p.target[0].reference).sort(), versions.sort());
    for (const proof of byAgent) assert(proof.agent.some(a => a.who.reference === "Practitioner/" + actor));
    if (process.argv.includes("--mixed")) {
      const op = url + "/$edit-draft";
      const inspect = async () => {
        const r = await call(op);
        assert.equal(r.status, 200, await r.clone().text().then(t=>t.slice(0,170)));
        const fields = (await r.json()).parameter;
        return Object.fromEntries(fields.map(x => [x.name, x.valueString ?? x.valueBoolean]));
      };
      const change = (revision, find, replace, path = op) =>
        call(path, "POST", {"content-type":"application/fhir+json"}, {resourceType:"Parameters",
          parameter:Object.entries({revision,find,replace}).map(([name,valueString])=>({name,valueString}))});
      const first = await inspect();
      assert.equal(first.live,true);
      assert.equal((await change(first.revision, " ", "abc")).status, 409);
      assert.equal((await change(first.revision, agent, "oops", root + "/fhir/Composition/meeting-notes/$edit-draft")).status,403);
      const humanStart = "An unsaved opening note.";
      const ending = "Escalate to the board.";
      // Hold browser saves. The agent must read live keystrokes, then
      // change only the end, with a real remote CodeMirror selection.
      let release;
      const blocked = new Promise(resolve => release = resolve);
      const intercept = async route => {
        if (route.request().method() === "PUT") await blocked;
        await route.continue();
      };
      await page.route(draft, intercept);
      try {
        await lines.filter({hasText:"Decision summary:"}).first().click();
        await page.keyboard.press("Home");
        await page.keyboard.insertText(humanStart + " ");
        let live = first;
        for(let i=0; i<40 && !live.markdown.includes(humanStart); i++){
          await page.waitForTimeout(75);
          live = await inspect();
        }
        assert(live.markdown.includes(humanStart));
        assert.deepEqual(await read(),final);
        const update = rev => change(rev, followUp, followUp + " " + ending);
        assert.equal((await update(first.revision)).status,409);
        const success = await update(live.revision);
        assert.equal(success.status,200,(await success.clone().text()).slice(0,200));
        await lines.filter({hasText:ending}).first().waitFor({timeout:5000});
        await page.locator(".folio-canvas .cm-ySelectionInfo").filter({hasText:"via agent"}).first().waitFor({state:"visible",timeout:5000});
        assert.equal((await update(live.revision)).status,409);
        verify(await read(), humanStart, ending, human, agent, followUp, second);
        assert.deepEqual(await read(url),published);
      } finally {
        release();
        await page.unroute(draft,intercept);
      }
      const again = "Browser still editing.";
      const later = saved();
      await type(again);
      await later;
      verify(await read(), humanStart, ending, again);
      console.log("Agent saw unsaved browser text, edited a distinct passage with a labeled cursor and preserved both edits across autosave");
    }
  } finally {
    await page.evaluate(() => { delete window.agentPrompt; delete navigator.clipboard; });
    if (grant?.id) {
      await revoke(grant.id);
      const refused = await fetch(draft, {
        headers: { authorization: "Bearer " + grant.token }, redirect: "error",
      });
      assert([401, 403].includes(refused.status), "Revoked draft token still accepted");
      if (process.argv.includes("--mixed")) {
        const live = await fetch(url + "/$edit-draft", {headers: {authorization:"Bearer " + grant.token}});
        assert([401,403].includes(live.status), "Revoked token can read unsaved typing");
      }
    }
  }
  console.log("Same-user draft agent and browser conflicts, live merge, human autosave, scope limits, provenance and revocation verified");
};
