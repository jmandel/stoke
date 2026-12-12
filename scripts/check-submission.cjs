// Exercise a version-bound request against the disposable local instance only.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:8798";
const id = "probe-" + crypto.randomUUID();
const owner = "u-you";
const ref = "Composition/" + id;
const fmg = process.argv.includes("--fmg");
const source = JSON.parse(
  execFileSync("bun", [
    "-e",
    `import {pageComposition} from './src/wiki/model';console.log(JSON.stringify(pageComposition({id:'${id}',author:'${owner}',space:'${
      fmg ? "cf-fhir" : "cf-fhiri"
    }',parent:${fmg ? "'cf-66928708'" : "undefined"},title:'Submission test',sections:[{markdown:'First scope'}]})))`,
  ])
);
async function api(method, path, body, version, expected = [200, 201, 204]) {
  const r = await fetch(origin + "/fhir/" + path, {
    method,
    redirect: "error",
    headers: {
      "x-stoke-acting-as": owner,
      accept: "application/fhir+json",
      "content-type": "application/fhir+json",
      ...(version ? { "If-Match": 'W/"' + version + '"' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => null);
  assert(expected.includes(r.status), method + " " + path + " " + r.status + " " + (data?.issue?.[0]?.diagnostics || ""));
  return data;
}
async function followup(page, first) {
  const newIds = [];
  async function step(action, values, target) {
    const path = target ? "Task/" + target.id : "Task";
    const args = [{ name: "transition", valueCode: action }];
    if (!target) {
      args.push(
        { name: "tracker", valueString: "FMG" },
        { name: "space", valueString: "FMG" },
        { name: "issueType", valueCode: action === "submit-proposal" ? "ig-proposal" : "publication-request" }
      );
    }
    const request = { resourceType: "Parameters", parameter: args };
    const form = await api("POST", path + "/$populate", request);
    const response = form.parameter.find((x) => x.name === "response").resource;
    response.status = "completed";
    response.item = Object.entries(values).map(([linkId, value]) => ({
      linkId,
      answer: [linkId === "decisiondate" ? { valueDate: value } : { valueString: value }],
    }));
    args.push({ name: "questionnaireResponse", resource: response });
    if (!target) {
      await api("POST", "Task/$create", request, undefined, [422]);
      args.push({
        name: "issue",
        resource: {
          resourceType: "Task",
          status: "draft",
          intent: "order",
          focus: { reference: ref },
          input: [{ ...first.input[0], valueUri: ref + "/_history/2" }],
        },
      });
    }
    const result = await api("POST", path + (target ? "/$transition" : "/$create"), request, target?.meta.versionId);
    if (!target && result.focus?.reference === ref) newIds.push(result.id);
    assert.equal(result.input[0].valueUri, ref + "/_history/2");
    return result;
  }
  try {
    const info = { summary: "Submission probe " + id, sponsor: "Test sponsor" };
    const vote = { motion: "Test evidence", decisiondate: "2026-10-14", minutes: "Test minutes" };
    const revised = await step("submit-proposal", info);
    await page.goto(origin + "/pages/cf-66928708");
    await page.getByRole("link", { name: "FMG queue", exact: true }).click();
    await page.getByText(info.summary, { exact: true }).first().waitFor();
    const approved = await step("approve", vote, revised);
    assert.equal(approved.businessStatus.coding[0].code, "approved");
    assert.equal((await api("GET", "Task/" + first.id)).businessStatus.coding[0].code, "returned");
    const pub = await step("submit-publication", {
      ...info,
      publicationversion: "Test release",
      readiness: "Test checklist",
    });
    await api("PUT", "Task/" + approved.id, { ...approved, code: pub.code }, approved.meta.versionId, [409]);
    const pending = await step("conditional", { ...vote, conditions: "Check warnings" }, pub);
    assert.equal(pending.status, "in-progress");
    const clear = await step("complete", { followupevidence: "Test evidence link" }, pending);
    const sent = await step("refer", { tscreferral: "Test referral" }, clear);
    assert.equal(sent.businessStatus.coding[0].code, "forwarded");
    assert(JSON.stringify(sent).includes("Check warnings"));
    console.log("FMG queue, return, revision approval, publication conditions, confirmation and referral verified.");
  } finally {
    for (const key of newIds) {
      const path = "Task/" + key;
      await api("DELETE", path, undefined, (await api("GET", path)).meta.versionId);
    }
  }
}

(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  let task;
  try {
    await api("PUT", ref, source);
    const p = await b.newPage({ viewport: { width: 1280, height: 850 } });
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort()
    );
    await p.addInitScript((owner) => localStorage.setItem("stoke.person", owner), owner);
    p.setDefaultTimeout(12000);
    p.on("pageerror", (e) => console.error(e.message.slice(0, 160)));
    p.on("response", (r) => {
      if (r.status() >= 400 && r.status() !== 404) console.error(r.status(), r.url().slice(0, 120));
    });
    await p.goto(origin + "/pages/" + id);
    if (fmg) {
      await p.getByText("Request FMG review").click();
      await p.getByLabel("Sponsoring work group").fill("FHIR Infrastructure");
      assert.equal(await p.locator('.iq-create form [aria-label="Title"]').inputValue(), "Submission test");
      await p.getByLabel("Sponsor approval and minutes").fill("Disposable test of evidence retention");
    } else {
      await p.getByRole("button", { name: "Linked issues" }).click();
      await p.getByText("Create linked issue").click();
      await p.locator(".iq-fields select").nth(0).selectOption("REQUEST");
      await p.locator(".iq-fields select").nth(1).selectOption("FMG");
      await p
        .getByLabel(/Summary/)
        .first()
        .fill("Check submitted version " + id);
    }
    const result = p.waitForResponse((r) => r.url().endsWith("Task/$create"));
    await p.locator(".iq-create form button.primary").click();
    const response = await result;
    task = await response.json();
    assert(response.ok(), task.issue?.[0]?.diagnostics);
    assert.equal(task.focus.reference, ref);
    assert.equal(task.input[0].valueUri, ref + "/_history/1");
    await p
      .locator(".iq-source-page")
      .getByText(/Submission test/)
      .waitFor();
    const current = await api("GET", ref);
    const draft = JSON.parse(
      execFileSync(
        "bun",
        [
          "-e",
          `import {draftComposition} from './src/wiki/model';console.log(JSON.stringify(draftComposition(await new Response(Bun.stdin.stream()).json(),{title:'Revised scope',sections:[{markdown:'Second scope'}]})))`,
        ],
        { input: JSON.stringify(current) }
      )
    );
    await api("PUT", ref + "-draft", draft);
    await api("POST", ref + "/$publish", undefined, "1");
    const saved = await api("GET", "Task/" + task.id);
    assert.equal(saved.input[0].valueUri, ref + "/_history/1");
    await api("PUT", "Task/" + task.id, { ...saved, input: [] }, saved.meta.versionId, [422]);
    if (fmg) {
      await p.getByRole("button", { name: "Request changes", exact: true }).click();
      await p.getByLabel("Requested changes").fill("Narrow the submitted scope");
      const posted = p.waitForResponse((r) => r.url().endsWith("/$transition"));
      await p.locator(".iq-sheet form button.primary").click();
      const response = await posted;
      assert(response.ok(), (await response.json()).issue?.[0]?.diagnostics);
    } else {
      const form = await api("GET", "Task/" + task.id + "/$populate?transition=start");
      const responseForm = form.parameter.find((x) => x.name === "response").resource;
      await api(
        "POST",
        "Task/" + task.id + "/$transition",
        {
          resourceType: "Parameters",
          parameter: [
            { name: "transition", valueCode: "start" },
            { name: "questionnaireResponse", resource: responseForm },
          ],
        },
        saved.meta.versionId
      );
    }
    task = await api("GET", "Task/" + task.id);
    assert.equal(task.status, fmg ? "completed" : "in-progress");
    if (fmg) assert(JSON.stringify(task).includes("Narrow the submitted scope"));
    assert.equal(task.input[0].valueUri, ref + "/_history/1");
    await p.setViewportSize({ width: 390, height: 840 });
    await p.goto(origin + "/pages/" + id + "?activity=issues");
    await p.getByRole("heading", { name: "Revised scope" }).waitFor();
    await p
      .locator(".folio-notes")
      .getByText(fmg ? "Submission test" : "Check submitted version", { exact: false })
      .click();
    await p
      .locator(".iq-source-page")
      .getByText(/Submission test/)
      .waitFor();
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await p
      .locator(".iq-source-page")
      .getByText(/Submission test/)
      .click();
    await p.getByRole("heading", { name: "Submission test" }).waitFor();
    assert(new URL(p.url()).searchParams.get("version") === "1");
    if (fmg) await followup(p, task);
    console.log("Created a linked issue across spaces, revised the page, rejected detachment and reopened the original.");
  } finally {
    await b.close();
    if (task?.resourceType === "Task" && task.focus?.reference === ref)
      await api("DELETE", "Task/" + task.id, undefined, (await api("GET", "Task/" + task.id)).meta.versionId);
    await api("DELETE", ref + "-draft", undefined, undefined, [200, 204, 404, 410]);
    await api("DELETE", ref, undefined, undefined, [200, 204, 404, 410]);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
