// Called by check-triage on a disposable Task. Exercise the proxy, including
// the role change between reading the form and trying to record the decision.
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
module.exports = async function checkAccess(page, path, key) {
  const admin = "u-you",
    reporter = "jira-import",
    assignee = "u-importer";
  async function call(who, method, path, body, version, status = 200) {
    const r = await fetch(origin + "/fhir/" + path, {
      method,
      redirect: "error",
      headers: {
        "x-stoke-acting-as": who,
        "content-type": "application/fhir+json",
        prefer: "return=representation",
        ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
      },
      body: body && JSON.stringify(body),
    });
    assert.equal(r.status, status, method + " " + path + " expected " + status + ", got " + r.status);
    return r.json();
  }
  const get = () => call(admin, "GET", path);
  let task = await get();
  const put = (who, patch, status) => call(who, "PUT", path, { ...task, ...patch }, task.meta.versionId, status);
  const practitioner = (id) => ({ reference: "Practitioner/" + id });
  assert.equal(task.requester.reference, practitioner(reporter).reference);
  for (const patch of [
    { description: "Edited" },
    { note: [{ text: "Edited" }] },
    { owner: practitioner(reporter) },
    { requester: practitioner(assignee) },
  ])
    await put(reporter, patch, 403);
  const group = await call(admin, "GET", "Group/stoke-issue-admins");
  await call(
    reporter,
    "PUT",
    "Group/stoke-issue-admins",
    { ...group, member: [{ entity: practitioner(reporter) }] },
    group.meta.versionId,
    403
  );
  await page.addInitScript((id) => localStorage.setItem("stoke.person", id), reporter);
  await page.goto(origin + "/browse/" + key);
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  const edit = page.getByRole("dialog");
  for (const label of ["Summary", "Description"])
    assert(await edit.getByRole("textbox", { name: label, exact: true }).evaluate((el) => el.readOnly));
  await page.keyboard.press("Escape");
  async function action(who, code, status = 200, preview = false) {
    const form = await call(who, "GET", path + "/$populate?transition=" + code);
    const qr = form.parameter.find((x) => x.name === "response").resource;
    qr.status = "completed";
    qr.item = [{ linkId: "note", answer: [{ valueString: "Test " + code }] }];
    const body = {
      resourceType: "Parameters",
      parameter: [
        { name: "transition", valueCode: code },
        { name: "questionnaireResponse", resource: qr },
      ],
    };
    const result = await call(
      who,
      "POST",
      path + (preview ? "/$validate-transition" : "/$transition"),
      body,
      task.meta.versionId,
      status
    );
    if (!preview && status === 200) task = result;
    return body;
  }
  // Use only the fixture group's empty rehearsal roster. A new term
  // takes effect immediately, and withdrawing it invalidates the preview.
  const space = task.extension.find((e) => e.url.endsWith("/issue-space")).valueReference.reference.split("/")[1];
  const roster = "Group/roster-" + space;
  const existing = await fetch(origin + "/fhir/" + roster, { redirect: "error" });
  assert([200, 404].includes(existing.status));
  const old = existing.ok ? await existing.json() : undefined;
  assert(!old?.member?.length, "Requires empty rehearsal roster");
  const ns = "https://stoke.exe.xyz/fhir";
  const term = {
    resourceType: "Group",
    id: "roster-" + space,
    actual: true,
    type: "practitioner",
    identifier: [{ system: ns + "/identifier/roster-for", value: space }],
    member: [
      {
        entity: practitioner(assignee),
        period: { start: "2020-01-01" },
        extension: [{ url: ns + "/StructureDefinition/roster-capacity", valueCode: "cochair" }],
      },
    ],
  };
  await call(assignee, "PUT", roster, term, old?.meta.versionId, 403);
  let rosterVersion = await call(admin, "PUT", roster, term, old?.meta.versionId, old ? 200 : 201);
  try {
    task = await put(assignee, { description: "Revised by the active chair" }, 200);
    const checked = await action(assignee, "request-input", 200, true);
    term.member[0].period.end = "2020-12-31";
    rosterVersion = await call(admin, "PUT", roster, term, rosterVersion.meta.versionId);
    await call(assignee,"POST",path+"/$transition",checked,task.meta.versionId,403);
    await put(assignee, { description: "Expired chair" }, 403);
  } finally {
    await call(admin, "PUT", roster, { ...term, member: [] }, rosterVersion.meta.versionId);
  }
  await action(reporter, "request-input", 403);
  task = await put(admin, { owner: practitioner(assignee) }, 200);
  await action(admin, "request-input");
  await action(reporter, "provide-input", 403);
  await action(assignee, "provide-input", 200, true);
  task = await put(admin, { owner: undefined }, 200);
  await action(assignee, "provide-input", 403);
  task = await put(admin, { owner: practitioner(assignee) }, 200);
  await action(assignee, "provide-input");
  assert.equal(task.businessStatus.coding[0].code, "triaged");
  await action(assignee, "withdraw", 403);
  await action(reporter, "withdraw");
  assert.equal((await get()).businessStatus.coding[0].code, "resolved-no-change");
  console.log("Protected report, role changes, assignee response and original submitter withdrawal passed");
};
