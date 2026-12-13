// Exercise a version-bound request against the disposable local instance only.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = process.argv.includes("--rehearsal") ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798";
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
  ]),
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
  assert(
    expected.includes(r.status),
    method + " " + path + " " + r.status + " " + (data?.issue?.[0]?.diagnostics || ""),
  );
  return data;
}
async function followup(page, first) {
  const newIds = [];
  async function step(action, values, target, rejectIncomplete = false) {
    const path = target ? "Task/" + target.id : "Task";
    const args = [{ name: "transition", valueCode: action }];
    if (!target) {
      args.push(
        { name: "tracker", valueString: "FMG" },
        { name: "space", valueString: "FMG" },
        { name: "issueType", valueCode: action === "submit-proposal" ? "ig-proposal" : "publication-request" },
      );
    }
    const request = { resourceType: "Parameters", parameter: args };
    const form = await api("POST", path + "/$populate", request);
    const response = form.parameter.find((x) => x.name === "response").resource;
    response.status = "completed";
    response.item = Object.entries(values).map(([linkId, value]) => ({
      linkId,
      answer: [
        ["decisiondate", "publisheddate"].includes(linkId)
          ? { valueDate: value }
          : linkId === "publishedurl"
            ? { valueUri: value }
            : linkId === "pollend"
              ? { valueDateTime: value }
              : { valueString: value },
      ],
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
    if (rejectIncomplete) {
      await api("POST", path + "/$transition", request, target.meta.versionId, [422]);
      return;
    }
    const result = await api("POST", path + (target ? "/$transition" : "/$create"), request, target?.meta.versionId);
    if (!target && result.focus?.reference === ref) newIds.push(result.id);
    assert.equal(result.input[0].valueUri, ref + "/_history/2");
    return result;
  }
  try {
    await page.setViewportSize({ width: 1280, height: 850 });
    const info = { summary: "Submission probe " + id, sponsor: "Test sponsor" };
    const vote = { motion: "Test evidence", decisiondate: "2026-10-14", minutes: "Test minutes" };
    const revised = await step("submit-proposal", info);
    await page.goto(origin + "/pages/cf-66928708");
    await page.getByRole("link", { name: "FMG queue", exact: true }).click();
    await page.getByText(info.summary, { exact: true }).first().waitFor();
    if (process.argv.includes("--terms")) {
      assert.equal(origin, "http://127.0.0.1:18879");
      const request = "Task/" + revised.id;
      const before = await api("GET", request);
      const dates = [];
      await require("./check-membership.cjs")(async decisiondate => {
        dates.push(decisiondate);
        // Attendance and the date do not establish a motion or tally.
        await step("approve", { decisiondate }, revised, true);
        assert.deepEqual(await api("GET", request), before);
      });
      assert.deepEqual(dates, ["2038-01-31", "2038-02-01"]);
      vote.decisiondate = dates[1];
      console.log("Pending proposal unchanged after incomplete decisions on both sides of a term boundary.");
    }
    const approved = await step("approve", vote, revised);
    assert.equal(approved.businessStatus.coding[0].code, "approved");
    assert.equal((await api("GET", "Task/" + first.id)).businessStatus.coding[0].code, "returned");
    await page.goto(origin + "/issues/new?tracker=FMG&space=FMG&type=publication-request");
    await page.getByPlaceholder("Find a published page by title").fill("Revised scope");
    await page.locator('.iq-page-choice a[href*="page='+id+'&version=2"]').click();
    await page.getByLabel("Version for publication", { exact: true }).fill("R3");
    await page.getByLabel("Sponsoring work group", { exact: true }).fill("Test sponsor");
    await page.getByLabel("Readiness checklist and QA evidence", { exact: true }).fill("Test checklist");
    await page.getByLabel("Reconciliation and withdrawals", { exact: true }).fill("Test reconciliation");
    const created = page.waitForResponse((r) => r.url().endsWith("/$create"));
    await page.locator(".iq-create form button.primary").click();
    const pub = await (await created).json();
    if (pub.focus?.reference === ref) newIds.push(pub.id);
    assert.equal(pub.input[0].valueUri, ref + "/_history/2");
    assert(JSON.stringify(pub).includes("Test reconciliation"));
    await api("PUT", "Task/" + approved.id, { ...approved, code: pub.code }, approved.meta.versionId, [409]);
    const pending = await step("conditional", { ...vote, conditions: "Check warnings" }, pub);
    assert.equal(pending.status, "in-progress");
    const clear = await step("complete-release", { followupevidence: "Test evidence link" }, pending);
    assert.equal(clear.status, "in-progress");
    const sent = await step("refer", { tscreferral: "Test referral" }, clear);
    assert.equal(sent.businessStatus.coding[0].code, "forwarded");
    assert(JSON.stringify(sent).includes("Check warnings"));
    const key = sent.identifier.find((i) => i.system.endsWith("/issue-key")).value;
    const onIssue = async (p) => p.goto(origin + "/browse/" + key);
    const submit = async (p) => {
      const saved = p.waitForResponse((r) => r.url().endsWith("/$transition"));
      await p.locator(".iq-sheet form button.primary").click();
      const response = await saved;
      const task = await response.json();
      assert(response.ok(), task.issue?.[0]?.diagnostics);
      return task;
    };
    await onIssue(page);
    await page.getByRole("button", { name: "Open simulated e-vote", exact: true }).click();
    const end = new Date(Date.now() + 3600000);
    const local = new Date(end.getTime() - end.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    await page.getByLabel("TSC e-vote deadline", { exact: true }).fill(local);
    const active = await submit(page);
    assert.equal(active.businessStatus.coding[0].code, "tsc-poll");
    const cast = async (p, choice, reason = "") => {
      await onIssue(p);
      await p.getByRole("button", { name: "Cast or update vote", exact: true }).click();
      const selected = await p.locator(".iq-sheet select").evaluate((s) => s.selectedOptions[0].text);
      assert.equal(selected, choice === "Refer to call" ? "Negative" : "Select…");
      await p.locator(".iq-sheet select").selectOption({ label: choice });
      if (reason) await p.getByLabel("Explanation", { exact: true }).fill(reason);
      return submit(p);
    };
    await cast(page, "Negative");
    await page.locator(".publication-counts").getByText("1 Abstain", { exact: true }).waitFor();
    const second = await page
      .context()
      .browser()
      .newPage({ viewport: { width: 390, height: 820 } });
    second.setDefaultTimeout(9000);
    await second.addInitScript(() => localStorage.setItem("stoke.person", "sim-ballot-b"));
    try {
      await cast(second, "Affirmative");
      await second.locator(".publication-counts").getByText("1 Affirmative", { exact: true }).waitFor();
      await second.locator(".publication summary").click();
      assert.equal(await second.locator(".publication-response").count(), 2);
      assert(await second.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await second.screenshot({ path: process.env.TMPDIR + "/tsc-mobile.png" });
    } finally {
      await second.close();
    }
    const voted = await cast(page, "Refer to call", "Review the package history");
    await page.locator(".publication-counts").getByText("1 Refer to call", { exact: true }).waitFor();
    await page.locator(".publication summary").click();
    assert.equal(await page.locator(".publication-response").count(), 2);
    await page.screenshot({ path: process.env.TMPDIR + "/tsc-desktop.png" });
    const call = await step("tsc-discuss", { tscdiscussion: "Review package history" }, voted);
    const passed = await step("tsc-approve", { tscdecision: "Simulation of call approval with correction" }, call);
    assert.equal(passed.status, "in-progress");
    const staff = await step("staff", { staffhandoff: "Test publishing handoff" }, passed);
    const released = await step(
      "publish",
      {
        publisheddate: "2026-11-02",
        publishedurl: "https://example.org/release",
        staffhandoff: "Test publishing handoff",
      },
      staff,
    );
    assert.equal(released.businessStatus.coding[0].code, "published");
    assert(JSON.stringify(released).includes("Test publishing handoff"));
    await onIssue(page);
    const progress = page.getByRole("region", { name: "Publication progress" });
    await progress.getByText("Test publishing handoff", { exact: true }).waitFor();
    assert.equal(
      await progress.getByRole("link", { name: /Published release/ }).getAttribute("href"),
      "https://example.org/release",
    );
    assert.equal(await page.getByRole("button", { name: "Cast or update vote" }).count(), 0);
    await progress.getByText("1 Refer to call", { exact: true }).waitFor();
    const other = await step("submit-publication", { ...info, publicationversion: "Second test release" });
    const secondReferral = await step(
      "refer",
      { tscreferral: "Test e-vote" },
      await step("approve-release", vote, other),
    );
    const secondPoll = await step("tsc-open", { pollend: end.toISOString() }, secondReferral);
    const negative = await step("tsc-vote", { position: "Negative", reason: "Test reason" }, secondPoll);
    const failed = await step("tsc-decline", { tscdecision: "Test failed vote" }, negative);
    assert.equal(failed.businessStatus.coding[0].code, "not-approved");
    console.log(
      "FMG return, revised approval, conditional approval, TSC referral, two voters, update, call, staff, release and failed poll verified.",
    );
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
        : r.abort(),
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
      // Existing version-bound request URLs remain readable.
      await p.goto(origin + "/issues/new?tracker=REQUEST&space=FMG&page="+id+"&version=1");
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
        { input: JSON.stringify(current) },
      ),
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
        saved.meta.versionId,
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
    console.log(
      "Created a linked issue across spaces, revised the page, rejected detachment and reopened the original.",
    );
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
