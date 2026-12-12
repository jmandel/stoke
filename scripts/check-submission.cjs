// Exercise a version-bound request against the disposable local instance only.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:8798";
const id = "probe-" + crypto.randomUUID();
const owner = "u-you";
const ref = "Composition/" + id;
const source = JSON.parse(
  execFileSync("bun", [
    "-e",
    `import {pageComposition} from './src/wiki/model';console.log(JSON.stringify(pageComposition({id:'${id}',author:'${owner}',space:'cf-fhiri',title:'Submission test',sections:[{markdown:'First scope'}]})))`,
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
    await p.getByRole("button", { name: "Linked issues" }).click();
    await p.getByText("Create linked issue").click();
    await p.locator(".iq-fields select").nth(0).selectOption("REQUEST");
    await p.locator(".iq-fields select").nth(1).selectOption("FMG");
    await p
      .getByLabel(/Summary/)
      .first()
      .fill("Check submitted version " + id);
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
    task = await api("GET", "Task/" + task.id);
    assert.equal(task.status, "in-progress");
    assert.equal(task.input[0].valueUri, ref + "/_history/1");
    await p.setViewportSize({ width: 390, height: 840 });
    await p.goto(origin + "/pages/" + id + "?activity=issues");
    await p.getByRole("heading", { name: "Revised scope" }).waitFor();
    await p.locator(".folio-notes").getByText("Check submitted version", { exact: false }).click();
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
    console.log("Created a linked issue across spaces, revised the page, rejected detachment and reopened the original.");
  } finally {
    await b.close();
    if (task?.resourceType === "Task" && task.focus?.reference === ref)
      await api("DELETE", "Task/" + task.id, undefined, task.meta.versionId);
    await api("DELETE", ref + "-draft", undefined, undefined, [200, 204, 404, 410]);
    await api("DELETE", ref, undefined, undefined, [200, 204, 404, 410]);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
