// Use an isolated copy of the simulated round and roster, never real voters.
// A work group resolves a disposable copy of a feedback Task. Only the copied fixture is removed.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.argv.includes("--rehearsal") ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798",
  local = process.argv.includes("--rehearsal") ? "http://127.0.0.1:8197/fhir/" : "http://127.0.0.1:8196/fhir/";
const id = "ballot-test-" + crypto.randomUUID().slice(0, 8),
  seed = "ballot-us-core-demo";
const title = "Ballot exercise " + id;
const key = "FHIR-" + (900000000 + parseInt(id.slice(-6), 16));
const taskPath = "Task/jira-" + key.toLowerCase();
const paths = ["Questionnaire/" + id, ...[0, 1, 2].map((n) => "QuestionnaireResponse/" + id + "-" + n)];
const closePaths = paths.slice(1).map((path) => path + "-close");
async function fhir(path, body) {
  const r = await fetch(local + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw Error("Fixture " + r.status + " " + path);
  return r.json();
}
async function create() {
  const task = await fhir("Task/jira-fhir-60100");
  task.id = taskPath.slice(5);
  delete task.meta;
  delete task.text;
  task.identifier = [{ ...task.identifier.find((i) => i.value === "FHIR-60100"), value: key }];
  const entry = [{ resource: task, request: { method: "PUT", url: taskPath, ifNoneMatch: "*" } }];
  for (const path of paths.slice(0, 3)) {
    const src = await fhir(path.replace(id, seed));
    const r = JSON.parse(JSON.stringify(src).replaceAll(seed, id));
    r.meta = { tag: r.meta.tag };
    delete r.text;
    if (r.resourceType === "Questionnaire") {
      r.title = title;
      r.code[0].code = "registration";
      r.status = "active";
    } else {
      r.item = r.item.filter((item) => ["organization", "explicit", "overall"].includes(item.linkId));
      for (const item of r.item) if (item.linkId !== "organization") item.answer[0].valueCoding.code = "no-vote";
    }
    entry.push({ resource: r, request: { method: "PUT", url: path, ifNoneMatch: "*" } });
  }
  await fhir("", { resourceType: "Bundle", type: "transaction", entry });
}
async function resolve() {
  const headers = { "x-stoke-acting-as": "u-you", "content-type": "application/fhir+json" };
  const url = origin + "/fhir/" + taskPath;
  const form = await (await fetch(url + "/$populate?transition=resolve-change", { headers })).json();
  const qr = form.parameter.find((x) => x.name === "response").resource;
  qr.status = "completed";
  qr.item = [
    { linkId: "resolution", answer: [{ valueCoding: { code: "persuasive" } }] },
    { linkId: "resolutiondescription", answer: [{ valueString: "Local simulation of a work group decision." }] },
    { linkId: "vote", item: [{ linkId: "votetext", answer: [{ valueString: "Simulation 3-0-0" }] }] },
  ];
  const r = await fetch(url + "/$transition", {
    method: "POST",
    headers: { ...headers, "if-match": 'W/"1"' },
    body: JSON.stringify({
      resourceType: "Parameters",
      parameter: [
        { name: "transition", valueCode: "resolve-change" },
        { name: "questionnaireResponse", resource: qr },
      ],
    }),
  });
  const data = await r.json();
  if (!r.ok) throw Error("Disposition " + r.status + " " + data.issue?.[0]?.diagnostics);
  assert.equal(data.businessStatus.coding[0].code, "resolved-change-required");
}
async function clean() {
  const remove = new Set();
  const related = await fhir(
    "QuestionnaireResponse?questionnaire=" +
      encodeURIComponent("https://stoke.exe.xyz/fhir/Questionnaire/" + id + "|1"),
  );
  for (const { resource } of related.entry || []) {
    if (
      resource.questionnaire.endsWith("/" + id + "|1") &&
      resource.subject.reference === "Practitioner/sim-ballot-c"
    ) {
      const path = "QuestionnaireResponse/" + resource.id;
      if (!paths.includes(path) && !closePaths.includes(path)) paths.push(path);
    }
  }
  const answers = await fhir("QuestionnaireResponse?subject=" + taskPath);
  const records = (answers.entry || []).map(({ resource: r }) => {
    assert.equal(r.subject.reference, taskPath);
    return "QuestionnaireResponse/" + r.id;
  });
  const fixture = new Set([...closePaths, ...paths.slice(1), paths[0], ...records, taskPath]);
  for (const path of fixture) {
    const b = await fhir("Provenance?target=" + path + "&_count=100");
    for (const { resource: r } of b.entry || []) {
      assert(r.target.every((t) => fixture.has(t.reference.split("/_history/")[0])));
      remove.add("Provenance/" + r.id);
    }
    remove.add(path);
  }
  await fhir("", {
    resourceType: "Bundle",
    type: "transaction",
    entry: [...remove].map((url) => ({ request: { method: "DELETE", url } })),
  });
}
async function agentVote() {
  const round = await fhir(paths[0]);
  const owner = "sim-ballot-b";
  const headers = { "content-type": "application/json", "x-stoke-acting-as": owner };
  const endpoint = origin + "/auth/agent-tokens";
  const minted = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ label: "Temporary ballot test", scope: "form:" + round.url, expiresInDays: 1 / 24 }),
  });
  assert.equal(minted.status, 201);
  const grant = await minted.json();
  try {
    const submission = await fhir(paths[2]);
    const send = () =>
      fetch(origin + "/fhir/" + paths[0] + "/$ballot", {
        method: "POST",
        headers: { "content-type": "application/fhir+json", authorization: "Bearer " + grant.token },
        body: JSON.stringify({
          resourceType: "Parameters",
          parameter: [
            { name: "roundVersion", valueString: round.meta.versionId },
            { name: "registration", valueString: submission.id },
            { name: "submissionVersion", valueString: submission.meta.versionId },
            { name: "action", valueCode: "abstain" },
          ],
        }),
      });
    assert((await send()).ok);
    assert.equal((await send()).status, 409);
    const audit = await fhir("Provenance?target=" + paths[2] + "&agent=Device/" + grant.device);
    assert(audit.entry?.some(({ resource: r }) => r.agent.some((a) => a.who.reference === "Practitioner/" + owner)));
  } finally {
    const revoke = await fetch(endpoint + "/" + grant.id + "/revoke", { method: "POST", headers, body: "{}" });
    assert(revoke.ok);
  }
}
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  const member = async (name) => {
    const p = await browser.newPage();
    await p.setExtraHTTPHeaders({ "cache-control": "no-store" });
    await p.addInitScript((name) => localStorage.setItem("stoke.person", name), name);
    p.setDefaultTimeout(9000);
    return p;
  };
  const home = async (p) => {
    await p.goto(origin + "/ballots");
    const section = p.locator("main>section").filter({ hasText: title });
    await section.waitFor();
    return section;
  };
  const command = async (p, area, name, code) => {
    await area.getByRole("button", { name, exact: true }).click();
    const result = p.waitForResponse((r) => r.url().endsWith(id + "/$ballot"));
    await p.getByRole("button", { name: "Confirm " + code, exact: true }).click();
    const r = await result;
    if (!r.ok()) throw Error(code + " " + r.status() + " " + (await r.json()).issue?.[0]?.diagnostics);
    return r.json();
  };
  const onIssue = async (p, key) => {
    await p.goto(origin + "/browse/" + key);
    const area = p.locator(".pc-strip").filter({ hasText: title });
    await area.waitFor();
    return area;
  };
  let seeded = false;
  try {
    await create();
    seeded = true;
    const chair = await member("sim-ballot-chair"),
      a = await member("sim-ballot-a"),
      b = await member("sim-ballot-b");
    const c = await member("sim-ballot-c");
    await c.setViewportSize({ width: 390, height: 830 });
    const enrollment = await home(c);
    const registered = await command(c, enrollment, "Join simulation", "register");
    assert.equal(registered.subject.reference, "Practitioner/sim-ballot-c");
    paths[3] = "QuestionnaireResponse/" + registered.id;
    closePaths[2] = paths[3] + "-close";
    const run = await home(chair);
    await command(chair, run, "Open simulation", "open");
    await agentVote();
    const testRef = paths[1];
    const original = await fhir(testRef);
    const forged = await fetch(origin + "/fhir/" + testRef, {
      method: "PUT",
      headers: { "x-stoke-acting-as": "sim-ballot-a", "content-type": "application/fhir+json" },
      body: JSON.stringify(original),
    });
    assert.equal(forged.status, 403);
    const denied = await fetch(origin + "/fhir/" + paths[0] + "/$ballot", {
      method: "POST",
      headers: { "x-stoke-acting-as": "u-you", "content-type": "application/fhir+json" },
      body: JSON.stringify({
        resourceType: "Parameters",
        parameter: [
          { name: "roundVersion", valueString: (await fhir(paths[0])).meta.versionId },
          { name: "action", valueCode: "affirmative" },
        ],
      }),
    });
    assert.equal(denied.status, 403);
    for (const k of [key, "FHIR-60093"]) await command(a, await onIssue(a, k), "Negative", "negative");
    await command(b, await onIssue(b, key), "Affirmative", "affirmative");
    await command(chair, await home(chair), "Close simulation", "close");
    await resolve();
    const outstanding = (await home(chair)).locator(".ballot-reconcile");
    await outstanding.getByRole("link", { name: key, exact: true }).waitFor();
    assert.match(await outstanding.innerText(), /Resolved.*change required/i);
    await command(a, await onIssue(a, key), "Withdraw", "withdraw");
    const remaining = (await home(chair)).locator(".ballot-reconcile");
    await remaining.getByRole("link", { name: "FHIR-60093", exact: true }).waitFor();
    assert.equal(await remaining.getByRole("link").count(), 1);
    const answer = (r, k) => r.item.find((i) => i.linkId === k).answer[0].valueCoding.code;
    const before = await fhir(closePaths[0]),
      after = await fhir(paths[1]);
    assert.equal(answer(before, "overall"), "negative");
    assert.equal(answer(after, "overall"), "negative");
    assert.equal(answer(await fhir(paths[2]), "overall"), "affirmative");
    assert.equal(answer(await fhir(paths[3]), "overall"), "no-vote");
    assert(!JSON.stringify(before).includes("withdraw"));
    assert(JSON.stringify(after).includes("withdraw"));
    const citation = before.item.find((i) => i.id === taskPath.slice(5));
    assert.equal(citation.item.find((i) => i.linkId === "revision").answer[0].valueString, "1");
    assert.equal((await fhir(taskPath)).meta.versionId, "2");
    await command(a, await onIssue(a, "FHIR-60093"), "Retract", "retract");
    assert.equal(answer(await fhir(paths[1]), "overall"), "abstain");
    assert.deepEqual(await fhir(closePaths[0]), before);
    await command(chair, await home(chair), "Finalize simulation", "final");
    assert.equal((await fhir(paths[0])).code[0].code, "final");
    console.log(
      "Eligibility, protected responses, two members, two feedback items, original close, resolution, withdrawal, retraction and final lock passed",
    );
  } finally {
    await browser.close();
    if (seeded) await clean();
  }
})();
