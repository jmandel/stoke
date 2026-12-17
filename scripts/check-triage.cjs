// Exercise the full issue journey on two disposable copies in the local HAPI.
// No changes to the original feedback, accounts or tracker counter.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const motion=process.argv.includes("--motion");
const stale=process.argv.includes("--stale");
const access=process.argv.includes("--access");
const rehearsal=stale||access||motion||process.argv.includes("--rehearsal");
const origin = rehearsal?"http://127.0.0.1:18879":"http://127.0.0.1:8798",
  local = rehearsal?"http://127.0.0.1:8197/fhir/":"http://127.0.0.1:8196/fhir/";
const n = 900000000 + require("node:crypto").randomInt(80000000);
const keys = ["FHIR-" + n, "FHIR-" + (n + 1)],
  paths = keys.map((k) => "Task/jira-" + k.toLowerCase());
const label = "probe-" + crypto.randomUUID().slice(0, 8);
async function fhir(path, entry) {
  const r = await fetch(local + path, {
    redirect: "error",
    method: entry ? "POST" : "GET",
    headers: { accept: "application/fhir+json", "content-type": "application/fhir+json" },
    body: entry && JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }),
  });
  assert(r.ok, "Fixture " + path + " " + r.status);
  return r.json();
}
// Hold the chair's request while a scoped agent reviews the exact same
// version and answers. After the chair commits, the agent is out of date.
async function checkDecision(page, submit, citation) {
  assert(motion && rehearsal);
  const actor={"x-stoke-acting-as":"u-you"};
  const issued=await page.request.post(origin+"/auth/agent-tokens",{
    headers:actor,data:{scope:"issue:"+paths[0].slice(5),label:"Motion rehearsal"}
  });
  assert.equal(issued.ok(),true,"Issue token HTTP "+issued.status());
  const token=await issued.json();
  const url=origin+"/fhir/"+paths[0]+"/$transition";
  const count=async type=>(await fhir(type+"?"+(type==="Provenance"?"target":"subject")+"="+paths[0]+"&_summary=count")).total;
  let held;
  try {
    const intercepted=Promise.withResolvers();
    await page.route(url,route=>intercepted.resolve(route),{times:1});
    await Promise.all([page.waitForRequest(url),submit.click()]);
    held=await intercepted.promise;
    const request=held.request();
    const data=request.postDataJSON();
    const before=await fhir(paths[0]);
    const version=request.headers()["if-match"];
    assert.equal(version,'W/"'+before.meta.versionId+'"');
    const items=data.parameter.find(x=>x.name==="questionnaireResponse").resource.item;
    assert(items.find(x=>x.linkId==="note").answer[0].valueString.includes(new URL(citation).search));
    const vote=items.find(x=>x.linkId==="vote").item;
    const answer=id=>vote.find(x=>x.linkId===id).answer[0];
    assert.deepEqual(["votefor","voteagainst","voteabstain"].map(id=>answer(id).valueInteger),[7,0,1]);
    assert.equal(answer("votedate").valueDate,"2028-01-10");
    const options={data,headers:{"content-type":"application/fhir+json","if-match":version,authorization:"Bearer "+token.token}};
    const preview=url.replace("$transition","$validate-transition");
    const original=await Promise.all([count("Provenance"),count("QuestionnaireResponse")]);
    const check=await page.request.post(preview,options);
    assert.equal(check.status(),200);
    assert.equal((await check.json()).resourceType,"OperationOutcome");
    assert.equal((await fhir(paths[0])).meta.versionId,before.meta.versionId);
    assert.deepEqual(await Promise.all([count("Provenance"),count("QuestionnaireResponse")]),original);
    const done=page.waitForResponse(url);
    await held.continue();
    held=undefined;
    const saved=await done;
    assert.equal(saved.status(),200);
    for(const target of [preview,url]){
      const stale=await page.request.post(target,options);
      assert.equal(stale.status(),409);
      assert.equal((await stale.json()).issue[0].code,"conflict");
    }
    assert.equal((await fhir(paths[0])).meta.versionId,(await saved.json()).meta.versionId);
    assert.deepEqual(await Promise.all([count("Provenance"),count("QuestionnaireResponse")]),original.map(n=>n+1));
    console.log("Agent checked the cited resolution without writing. Stale preview and submit rejected after one human decision.");
  } finally {
    if(held)await held.abort();
    const revoked=await page.request.post(origin+"/auth/agent-tokens/"+token.id+"/revoke",{headers:actor});
    assert(revoked.ok());
  }
}
async function fixture() {
  const entry = [];
  for (const [i, key] of keys.entries()) {
    const src = await fhir("Task/jira-fhir-" + [60100, 60093][i]);
    assert.equal(src.businessStatus.coding[0].code, "triaged");
    if(access) src.requester={reference:"Practitioner/jira-import"};
    src.id = paths[i].slice(5);
    delete src.text;
    delete src.meta;
    src.identifier = [{ system: src.identifier.find((x) => x.system.endsWith("/issue-key")).system, value: key }];
    entry.push({ resource: src, request: { method: "PUT", url: paths[i], ifNoneMatch: "*" } });
  }
  await fhir("", entry);
}
async function cleanup() {
  const remove = new Set(),
    owned = new Set(paths);
  for (const path of paths) {
    const answers = await fhir("QuestionnaireResponse?subject=" + path + "&_count=100");
    for (const { resource: r } of answers.entry || []) {
      assert.equal(r.subject.reference, path);
      owned.add("QuestionnaireResponse/" + r.id);
    }
  }
  for (const path of owned) {
    for (const { resource: r } of (await fhir("Provenance?target=" + path + "&_count=100")).entry || []) {
      assert(r.target.every((t) => owned.has(t.reference.split("/_history/")[0])));
      remove.add("Provenance/" + r.id);
    }
  }
  await fhir(
    "",
    [...remove, ...[...owned].reverse()].map((url) => ({ request: { method: "DELETE", url } })),
  );
}
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  let seeded = false;
  try {
    await fixture();
    seeded = true;
    const p = await b.newPage({ viewport: { width: 1420, height: 880 } });
    p.setDefaultTimeout(13000);
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    if(access) return await require("./check-issue-access.cjs")(p,paths[0],keys[0]);
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    await p.setExtraHTTPHeaders({ "cache-control": "no-store" });
    const button = (name) => p.getByRole("button", { name, exact: true });
    await p.goto(origin + "/issues?q=" + encodeURIComponent("key IN (" + keys.join(", ") + ") ORDER BY key"));
    const rows = p.locator("tr[data-key]");
    await rows.first().focus();
    await p.keyboard.press("x");
    await p.keyboard.press("j");
    await p.keyboard.press("x");
    assert.equal(await p.locator('tr[aria-selected="true"]').count(), 2);
    await p.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    await button("Copy snapshot").click();
    await p.waitForFunction(async () => (await navigator.clipboard.readText()).startsWith("| Issue revision |"));
    const table = await p.evaluate(() => navigator.clipboard.readText());
    const links = [...table.matchAll(/\]\((\/browse\/[^)]+)\)/g)].map((m) => m[1]);
    assert.deepEqual(links, paths.map((path, i) => "/browse/" + keys[i] + "?revision=" + path + "/_history/1"));
    await button("Review & edit").click();
    await p.getByPlaceholder("Label", { exact: true }).fill(label);
    await button("Preview edit").click();
    await button("Apply to 2").click();
    await p.locator(".iq-sheet").waitFor({ state: "hidden" });
    for (const path of paths) assert(JSON.stringify(await fhir(path)).includes(label));
    console.log("Keyboard selection and transactional bulk edit verified");
    let citation;
    if(motion || stale){
      await p.goto(origin+"/pages/new?space=FHIRI&minutes&series="+label+"&day=2028-01-10");
      await button("Create draft").click();
      await button("Markdown").click();
      await p.locator(".cm-content[contenteditable=true]").first().click();
      await p.keyboard.press("Control+End");
      await p.keyboard.insertText("\n\nDiscussion of "+keys[0]+" and "+keys[1]+"\n\n");
      await button("Write").click();
      await button("Motion").click();
      const dialog=p.getByRole("dialog");
      for (const [name,value] of Object.entries({text:"Test change",moved:"Test mover",seconded:"Test second",yes:"7",no:"0",abstain:"1",keys:stale?keys.join(", "):keys[0],withdrawn:stale?"":keys[1]}))
        await dialog.locator('[name="'+name+'"]').fill(value);
      await dialog.locator('[name=outcome]').selectOption("Carried");
      await dialog.getByRole("button",{name:"Insert",exact:true}).click();
      await p.getByTitle("Edit Motion",{exact:true}).click();
      assert.equal(await dialog.locator('[name=yes]').inputValue(),"7");
      await button("Update").click();
      await button("Review changes").click();
      await button("Publish").click();
      await button("Copy motion link").click();
      await p.waitForFunction(async()=> (await navigator.clipboard.readText()).includes("&motion="));
      citation=await p.evaluate(()=>navigator.clipboard.readText());
      assert.equal(new URL(citation).origin,origin);
      await p.goto(citation);
      await p.locator(".recorded-motion.targeted").waitFor();
      await p.setViewportSize({width:320,height:800});
      assert(await p.locator(".recorded-motion").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await p.setViewportSize({width:1420,height:880});
      await p.goto(origin + "/issues?q=" + encodeURIComponent("key IN (" + keys.join(", ") + ") ORDER BY key"));
    }
    if (stale || process.argv.includes("--batch")) {
      if(!stale) await p.reload();
      await rows.first().focus();
      for (const key of ["x", "j", "x"]) await p.keyboard.press(key);
      await button("Review & edit").click();
      await p.getByLabel("Bulk action").selectOption(stale?"tx/resolve-change":"tx/propose");
      await button("Review forms").click();
      for (const key of keys) {
        await button("Stage " + key).waitFor();
        await p.locator(".iq-sheet form").getByLabel("Resolution", { exact: true }).first().selectOption({ label: "Persuasive" });
        await p.locator(".iq-sheet form").getByLabel("Resolution Description", { exact: true }).first().fill("Test proposal " + key);
        if(stale){
          const form=p.locator(".iq-sheet form");
          await form.locator(".iq-motion-source summary").click();
          await form.getByLabel("Motion link").fill(citation);
          await button("Check motion").click();
          await button("Copy vote and citation").click();
        }
        await button("Stage " + key).click();
      }
      await button("Withdraw").last().click();
      await button("Restore to batch").click();
      assert.equal(await p.locator(".iq-sheet form").getByLabel("Resolution Description", { exact: true }).first().inputValue(), "Test proposal " + keys[1]);
      await button("Stage " + keys[1]).click();
      const checks=[];
      const capture=r=>{ if(r.url().endsWith("/$validate-transition")) checks.push(r); };
      p.on("request",capture);
      const check = p.waitForRequest(r => r.url().endsWith("/$validate-transition"));
      await button("Check changes").click();
      await button("Submit 2 changes").waitFor();
      p.off("request",capture);
      const preview = await check;
      const conflict = await p.request.post(preview.url(), { data: preview.postDataJSON(), headers: {
        "x-stoke-acting-as": "u-you", "if-match": 'W/"1"', "content-type": "application/fhir+json" }});
      assert.equal(conflict.status(), 409);
      for (const path of paths) {
        assert.equal((await fhir(path)).meta.versionId,"2");
        assert.equal((await fhir("QuestionnaireResponse?subject=" + path)).entry?.length || 0, 0);
      }
      if(stale){
        const edited=await fhir(paths[1]);
        edited.description="Revised while reviewing "+label;
        const update=await p.request.put(origin+"/fhir/"+paths[1],{data:edited,headers:{
          "x-stoke-acting-as":"u-you","if-match":'W/"2"',"content-type":"application/fhir+json"}});
        assert(update.ok());
        const headers={"x-stoke-acting-as":"u-you"};
        const issued=await p.request.post(origin+"/auth/agent-tokens",{headers,
          data:{scope:"issues:"+paths.map(x=>x.slice(5)).join(","),label:"Batch rehearsal"}});
        assert(issued.ok());
        const token=await issued.json();
        try {
          assert.equal(checks.length,2);
          for(const [i,path] of paths.entries()){
            const request=checks.find(r=>r.url().endsWith("/"+path+"/$validate-transition"));
            const response=await p.request.post(request.url(),{data:request.postDataJSON(),headers:{
              authorization:"Bearer "+token.token,"content-type":"application/fhir+json","if-match":request.headers()["if-match"]}});
            assert.equal(response.status(),i===1?409:200);
            assert.equal((await fhir(path)).meta.versionId,i===1?"3":"2");
          }
        } finally {
          assert((await p.request.post(origin+"/auth/agent-tokens/"+token.id+"/revoke",{headers})).ok());
        }
        await button("Submit 2 changes").click();
        await button("Review latest").waitFor();
        assert(await button("Check changes").isDisabled());
        await button("Review latest").click();
        await p.getByText(edited.description,{exact:true}).first().waitFor();
        await p.getByText("Changed fields include Summary.",{exact:true}).waitFor();
        const description=p.locator(".iq-sheet form").getByLabel("Resolution Description",{exact:true}).first();
        assert.equal(await description.inputValue(),"Test proposal "+keys[1]);
        await p.locator(".iq-sheet form").getByRole("button",{name:"Cancel",exact:true}).click();
        assert(await button("Check changes").isDisabled());
        await button("Review latest").click();
        await button("Stage "+keys[1]).click();
      }else{
        await p.route("**/" + paths[1] + "/$transition", route => route.fulfill({status:503, json:{error:"Simulated network failure"}}), {times:1});
        await button("Submit 2 changes").click();
        await p.getByText("Simulated network failure").waitFor();
      }
      await button("Check changes").click();
      await button("Submit 1 change").click();
      await p.getByText(/2 saved .*0 pending/).waitFor();
      for (const path of paths) {
        assert.equal((await fhir(path)).meta.versionId,stale&&path===paths[1]?"4":"3");
        const responses=(await fhir("QuestionnaireResponse?subject=" + path)).entry;
        assert.equal(responses.length,1);
        if(stale){
          assert.equal((await fhir(path)).businessStatus.coding[0].code,"resolved-change-required");
          assert(JSON.stringify(responses[0].resource.item).includes(new URL(citation).search));
        }
      }
      console.log("Staged revision checks, withdrawal, partial completion and retry verified.");
      return;
    }
    await rows.first().focus();
    await p.keyboard.press("Enter");
    await p.locator(".iq-preview h1").waitFor();
    await button("Back to results").click();
    assert(new URL(p.url()).searchParams.get("q").includes(keys[1]));
    const form = p.locator(".iq-sheet form");
    const field = (name) => form.getByLabel(name, { exact: true }).first();
    async function openAction(key, name) {
      await p.goto(origin + "/browse/" + key);
      await p.locator(".iq-flow[aria-busy=false]").first().waitFor();
      if (await button(name).count()) await button(name).click();
      else {
        await button("More actions").click();
        await p
          .getByRole("menuitem")
          .filter({ hasText: new RegExp("^" + name + "\\s*→") })
          .click();
      }
      await form.waitFor();
    }
    async function move(name, expected, fill, checkCitation=false) {
      await openAction(keys[0],name);
      if (fill) await fill();
      const result = p.waitForResponse((r) => r.url().endsWith("/$transition"));
      const submit=form.locator("button.primary");
      if(motion && checkCitation) await checkDecision(p,submit,citation);
      else await submit.click();
      const res = await result;
      assert(res.ok(), name + " status " + res.status());
      const task = await res.json();
      assert.equal(task.businessStatus.coding[0].code, expected);
      assert.equal(task.id, paths[0].slice(5));
      console.log(name, "verified");
      return task;
    }
    if(motion){
      await openAction(keys[1],"Resolve: change required");
      await form.locator(".iq-motion-source summary").click();
      await field("Motion link").fill(citation);
      await button("Check motion").click();
      await form.getByText(keys[1]+" was withdrawn from this motion.",{exact:true}).waitFor();
      assert.equal(await button("Copy vote and citation").count(),0);
      assert.equal(await field("Note").inputValue(),"");
      await form.getByRole("button",{name:"Cancel",exact:true}).click();
      console.log("Published motion excluded the withdrawn issue");
    }
    const note = "Simulated proposal rationale";
    await move("Propose disposition", "triaged", async () => {
      await field("Resolution").selectOption({ label: "Persuasive" });
      await field("Resolution Description").fill("Simulation of a work group change request");
      await field("Note").fill(note);
    });
    await move("Resolve: change required", "resolved-change-required", async () => {
      assert.equal(await field("Resolution").evaluate((x) => x.selectedOptions[0].text), "Persuasive");
      await button("Use as note").click();
      assert((await field("Note").inputValue()).includes(note));
      if(motion){
        await form.locator(".iq-motion-source summary").click();
        await field("Motion link").fill(citation);
        await button("Check motion").click();
        await button("Copy vote and citation").click();
        const saved=await field("Note").inputValue();
        assert(saved.includes(note)&&saved.includes("&motion="));
      }else await field("Vote as minuted").fill("Demo motion 7-0-1");
    },true);
    if(motion){
      // A correction to published minutes must not rewrite a recorded decision.
      const original=new URL(citation);
      const recorded=await fhir(paths[0]);
      await p.goto(origin+original.pathname+"/edit");
      await p.getByTitle("Edit Motion",{exact:true}).click();
      await p.getByRole("dialog").locator('[name=yes]').fill("8");
      await button("Update").click();
      await button("Review changes").click();
      await button("Publish").click();
      await p.locator(".motion-tally b").filter({hasText:/^8$/}).waitFor();
      await button("Copy motion link").click();
      await p.waitForFunction(async old=>(await navigator.clipboard.readText())!==old,citation);
      const corrected=new URL(await p.evaluate(()=>navigator.clipboard.readText()));
      assert.equal(corrected.searchParams.get("motion"),original.searchParams.get("motion"));
      assert.notEqual(corrected.searchParams.get("version"),original.searchParams.get("version"));
      await p.goto(citation);
      assert.equal(await p.locator(".recorded-motion.targeted .motion-tally b").first().innerText(),"7");
      assert.equal((await fhir(paths[0])).meta.versionId,recorded.meta.versionId);
      const evidence=(await fhir("QuestionnaireResponse?subject="+paths[0])).entry.map(e=>e.resource);
      const originalVote=evidence.find(q=>JSON.stringify(q).includes(original.search));
      assert.equal(originalVote.item.find(x=>x.linkId==="vote").item.find(x=>x.linkId==="votefor").answer[0].valueInteger,7);
      console.log("Corrected minutes retain a distinct version. The recorded decision still cites its original tally.");
      // Another editor updates the second issue while the chair reads the minutes.
      const list=origin+"/issues?q="+encodeURIComponent("key IN ("+keys.join(", ")+") ORDER BY updated DESC");
      await p.goto(list);
      await rows.first().waitFor();
      assert.equal(await rows.first().getAttribute("data-key"),keys[0]);
      await rows.first().click();
      const preview=p.locator(".iq-preview");
      await preview.getByRole("heading",{name:"Links",exact:true}).scrollIntoViewIfNeeded();
      await preview.locator(".iq-mention a").first().click();
      await p.waitForURL(new RegExp("mention="+keys[0]));
      const peer=await fhir(paths[1]);
      peer.description="Newer discussion "+label;
      const changed=await p.request.put(origin+"/fhir/"+paths[1],{data:peer,headers:{
        "x-stoke-acting-as":"u-you","if-match":'W/"'+peer.meta.versionId+'"',"content-type":"application/fhir+json"}});
      assert(changed.ok());
      await p.goBack();
      await preview.getByText("2 of 2",{exact:true}).waitFor();
      await button("Back to results").click();
      await p.waitForURL(list);
      await p.waitForFunction(key=>document.activeElement?.getAttribute("data-key")===key,keys[0]);
      assert.equal(await rows.first().getAttribute("data-key"),keys[1]);
      console.log("Return from minutes followed the issue key after a live reorder.");
    }
    const reopened = await move("Reopen", "triaged", async () => {
      await field("Why reopen?").fill("Test reconsideration");
      await field("For").fill("8");
      await field("Against").fill("0");
      await field("Abstain").fill("0");
    });
    assert(!reopened.statusReason);
    assert(!JSON.stringify(reopened).includes("Demo motion"));
    assert(!JSON.stringify(reopened).includes("Simulation of a work group change request"));
    const revised = await move("Resolve: change required","resolved-change-required",async()=>{
      assert.equal(await field("For").inputValue(),"");
      await field("Resolution").selectOption({label:"Persuasive"});
      await field("Resolution Description").fill("Revised disposition");
      await field("Vote as minuted").fill("Replacement vote 9-0-0");
    });
    assert(JSON.stringify(revised).includes("Replacement vote 9-0-0"));
    await move("Apply", "applied", async () => field("Applied for Version").fill("Test release"));
    await move("Publish", "published");
    const answers = (await fhir("QuestionnaireResponse?subject=" + paths[0])).entry.map((e) => e.resource);
    assert.equal(answers.length, 6);
    const motionRecord=answers.find(x=>JSON.stringify(x).includes("Test reconsideration"));
    const counts=motionRecord.item.find(x=>x.linkId==="vote").item;
    assert.deepEqual(["votefor","voteagainst","voteabstain"].map(k=>counts.find(x=>x.linkId===k).answer[0].valueInteger), [8,0,0]);
    assert(answers.some((x) => JSON.stringify(x).includes(motion?"&motion=":"Demo motion")));
    assert(answers.some((x) => JSON.stringify(x).includes("Test reconsideration")));
    assert.equal((await fhir(paths[1])).meta.versionId, motion?"3":"2");
    for (const width of [1420, 390]) {
      await p.setViewportSize({ width, height: 844 });
      await p.goto(origin + links[0]);
      await p.getByText("Snapshot · revision 1").waitFor();
      assert.equal(await p.locator(".iq-facts").getByText(label).count(), 0);
      assert.equal(await button("Edit").count(), 0);
      assert.equal(await p.locator(".iq-detail .iq-actions, .iq-detail .iq-notes").count(), 0);
      assert.equal(await p.locator(".iq-facts a.iq-more").getAttribute("href"), "/fhir/" + paths[0] + "/_history/1");
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await p.getByText("Open current issue").click();
      await p.locator(".iq-facts").getByText(label).first().waitFor({state:"attached"});
    }
    await p.goto(origin + links[0].replace(keys[0], keys[1]));
    await p.getByRole("alert").getByText(/does not match/).or(p.getByText(/does not match/)).first().waitFor();
    console.log("Snapshot links verified against prior and current Tasks at desktop and mobile widths.");
    console.log("History retained the proposal and vote. Reopen cleared the current decision.");
  } finally {
    await b.close();
    if (seeded) await cleanup();
  }
})();
