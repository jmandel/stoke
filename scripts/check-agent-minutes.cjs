// Isolated rehearsal only. Intercept the clipboard locally and never log prompt or token.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const origin = "http://127.0.0.1:18879";
const f = origin + "/fhir/";
const actor = { "X-Stoke-Acting-As": "u-you" };
const run = randomUUID().slice(0, 8);
const task = "Check the unresolved FHIR agenda and add an issue reference for discussion.";
const get = async (url, headers = {}) => {
  assert.equal(new URL(url).origin, origin);
  const res = await fetch(url, { headers, redirect: "error" });
  assert(res.ok, "read failed " + res.status);
  return res.json();
};
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  let grant;
  try {
    const p = await b.newPage({ viewport: { width: 1366, height: 900 } });
    p.setDefaultTimeout(16000);
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await p.addInitScript(() => {
      localStorage.setItem("stoke.person", "u-you");
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copied = text;
          },
        },
      });
    });
    const button = (name) => p.getByRole("button", { name, exact: true });
    const series = "Minutes rehearsal " + run;
    const params = new URLSearchParams({
      space: "FHIRI",
      minutes: "",
      day: "2028-03-21",
      zone: "America/New_York",
      series,
      template: "cf-tpl-41386032",
      parent: "cf-40743450",
    });
    await p.goto(origin + "/pages/new?" + params);
    await p.getByLabel("Include a live issue list").check();
    await p.locator("textarea.mono").fill("in this space\ntracker = FHIR AND done = false\nORDER BY updated DESC\nshow key, status");
    await button("Create draft").click();
    await p.waitForURL(/\/p\/[^/]+\/minutes-.*\/edit$/);
    const id = new URL(p.url()).pathname.split("/")[3];
    const page = f + "Composition/" + id,
      draft = page + "-draft";
    const reserved = await get(page);
    assert.equal(reserved.status, "preliminary");
    await button("Agent").click();
    const dialog = p.getByRole("dialog", { name: "Agent instructions" });
    await dialog.getByLabel("Task").fill(task);
    await dialog.getByLabel("Access").selectOption("draft:" + id);
    const created = p.waitForResponse(
      (r) => r.url() === origin + "/auth/agent-tokens" && r.request().method() === "POST",
    );
    await button("Create token & copy").click();
    grant = await (await created).json();
    assert(grant.token);
    await dialog.waitFor({ state: "hidden" });
    const prompt = await p.evaluate(() => {
      const text = window.copied;
      delete window.copied;
      return text;
    });
    for (const fragment of [
      series,
      task,
      "America/New_York",
      "2028-03-21",
      "Composition/cf-40743450",
      "Composition/cf-tpl-41386032/_history/",
      "GET " + draft,
      "PUT " + draft,
      "GET " + page + "/$render?draft=true",
      grant.token,
    ])
      assert(prompt.includes(fragment), "missing instruction " + (fragment === grant.token ? "token" : fragment));
    assert(!prompt.includes("$publish"));
    const headers = { authorization: "Bearer " + grant.token };
    const initial = await get(draft, headers);
    const render = async () => {
      const output = await get(page + "/$render?draft=true", headers);
      const embed = output.parameter.find(
        (e) =>
          e.name === "embed" &&
          e.part.some(
            (x) =>
              x.name === "query" && x.valueString.includes("done = false") && x.valueString.includes("tracker = FHIR"),
          ),
      );
      assert(embed, "missing live agenda");
      assert(!embed.part.some((x) => x.name === "error"));
      const link = embed.part.find((x) => x.name === "row")?.part.find((x) => x.name === "link")?.valueString;
      assert(link, "expected an unresolved issue in rehearsal");
      const key = new URL(link).pathname.split("/").pop();
      assert(/^FHIR-\d+$/.test(key));
      return key;
    };
    const key = await render();
    const update = async (d) => {
      const field = d.section
        .flatMap((s) => s.extension || [])
        .find((e) => e.valueMarkdown?.includes("tracker = FHIR"));
      assert(field);
      field.valueMarkdown += "\n\nDiscussion reference [" + key + "](/browse/" + key + ")";
      return fetch(draft, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/fhir+json", "if-match": 'W/"' + d.meta.versionId + '"' },
        body: JSON.stringify(d),
        redirect: "error",
      });
    };
    await button("Markdown").click();
    const editor = p.locator(".cm-content[contenteditable=true]").first();
    await editor.click();
    await p.keyboard.press("Control+End");
    const marker = "Chair note " + run;
    const checkpoint = p.waitForResponse((r) => r.url() === draft && r.request().method() === "PUT" && r.ok());
    await p.keyboard.insertText("\n\n" + marker + "\n\n- [ ] Unassigned: Check the example "+run+"\n- [x] Unassigned: Finished "+run);
    await checkpoint;
    assert([409, 412].includes((await update(initial)).status), "stale draft must fail");
    const current = await get(draft, headers);
    assert(JSON.stringify(current.section).includes(marker));
    // Discard the reply. A scoped agent must be able to recover with a read
    // even if the server committed just before its connection dropped.
    await update(structuredClone(current));
    const recovered=await get(draft, headers);
    assert.equal(recovered.section.flatMap(s=>s.extension || []).map(e=>e.valueMarkdown || "").join("").split("Discussion reference").length,2);
    assert([409,412].includes((await update(structuredClone(current))).status));
    assert.equal((await get(draft,headers)).meta.versionId,recovered.meta.versionId);
    await button("Preview").click();
    const preview = p.locator(".folio-preview");
    await preview
      .getByText(/Discussion reference/)
      .first()
      .waitFor();
    assert((await preview.innerText()).includes(marker));
    const saved = await get(draft, headers);
    assert(JSON.stringify(saved.section).includes(marker));
    assert(JSON.stringify(saved.section).includes("/browse/" + key));
    await render();
    const publish = await fetch(page + "/$publish", {
      method: "POST",
      headers: { ...headers, "if-match": 'W/"' + saved.meta.versionId + '"' },
      redirect: "error",
    });
    assert.equal(publish.status, 403);
    assert.equal((await get(page)).meta.versionId, reserved.meta.versionId);
    assert(
      JSON.stringify(await get(f + "Provenance?target=Composition/" + id + "-draft")).includes(
        "Device/" + grant.device,
      ),
    );
    console.log("Scoped agent, stale write, lost reply, human preview, attribution and publication refusal passed");
    await button("Review changes").click();
    await button("Publish").click();
    await p.waitForURL(url=>url.pathname.endsWith("/"+id));
    const version=(await get(page)).meta.versionId;
    await p.getByRole("link",{name:"Create next week’s minutes"}).click();
    await p.getByLabel("Include a live issue list").check();
    await p.getByLabel("Reuse a list from the previous minutes").selectOption({index:1});
    assert.match(await p.locator("textarea.mono").inputValue(),/show key, status$/);
    await p.getByLabel("Open actions").selectOption("previous");
    await button("Create draft").click();
    await p.waitForURL(/\/p\/[^/]+\/minutes-.*\/edit$/);
    const next=f+"Composition/"+new URL(p.url()).pathname.split("/")[3];
    await button("Markdown").click();
    await p.locator(".cm-content").first().waitFor();
    const nextDraft=JSON.stringify((await get(next+"-draft",actor)).section);
    assert(nextDraft.includes(id+"?version="+version));
    assert(!nextDraft.includes(marker) && !nextDraft.includes("Check the example "+run));
    const output=await get(next+"/$render?draft=true",actor);
    const action=output.parameter.find(e=>e.name==="embed"&&e.part.some(x=>x.name==="query"&&x.valueString.includes("pageid")));
    assert(action && JSON.stringify(action).includes("Check the example "+run),"missing open action");
    assert(!JSON.stringify(action).includes("Finished "+run));
    assert.equal((await get(page)).meta.versionId,version);
    console.log("Next week retained the agenda query, versioned approval link and one live unfinished action");
  } finally {
    try {
      if (grant?.token) {
        const revoked = await fetch(origin + "/auth/agent-tokens/" + grant.id + "/revoke", {
          method: "POST",
          headers: actor,
          redirect: "error",
        });
        assert(revoked.ok, "revoke failed");
        assert.equal(
          (
            await fetch(f + "Composition/cf-40743450", {
              headers: { authorization: "Bearer " + grant.token },
              redirect: "error",
            })
          ).status,
          401,
        );
        console.log("Revoked credential refused");
      }
    } finally {
      await b.close();
    }
  }
})();
