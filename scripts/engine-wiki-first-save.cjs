const assert = require("node:assert/strict");

// Both clients have an empty search. Even if a stale browser sends no
// version at all, a first save must never replace an existing draft.
module.exports = async function firstSave(root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = root + "/fhir/Composition/meeting-notes";
  const draft = page + "-draft";
  const tokens = root + "/auth/agent-tokens";
  const headers = {"content-type":"application/json", "x-stoke-acting-as":"drew"};
  const issued = await fetch(tokens, {method:"POST", headers, body:JSON.stringify({
    scope:"draft:meeting-notes", label:"Meeting editor", expiresInDays:1,
  })});
  assert.equal(issued.status, 201);
  const grant = await issued.json();
  const auth = {authorization:"Bearer " + grant.token};
  const read = async path => {
    const response = await fetch(path, {headers:auth});
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const lookup = root + "/fhir/Composition?_id=meeting-notes-draft";
    assert.equal((await read(lookup)).entry?.length ?? 0, 0);
    if (process.argv.includes("--mixed")) {
      for (const query of ["&_id=wgm-week","&_include=Composition:subject"]) {
        assert.equal((await fetch(lookup + query, {headers:auth})).status, 403);
      }
    }
    const {meta, text, attester, ...original} = await read(page);
    const ext = {url:"https://stoke.exe.xyz/fhir/StructureDefinition/draft-of", valueReference:{reference:"Composition/meeting-notes"}};
    const send = (actor, title) => fetch(draft, {
      method:"PUT", headers:{"content-type":"application/fhir+json", ...actor},
      body:JSON.stringify({...original, id:"meeting-notes-draft", status:"preliminary", title,
        extension:[...(original.extension || []), ext]}),
    });
    const first = await send(auth, "Agent started this draft");
    assert(first.ok, "First draft save returned " + first.status);
    const browser = {"x-stoke-acting-as":"sam", "x-stoke-doc-lineage":"browser-123"};
    assert([409,412].includes((await send(browser, "Browser started this draft")).status));
    assert([409,412,428].includes((await send(auth, "Second unversioned write")).status));
    const saved = await read(draft);
    assert.equal(saved.title, "Agent started this draft");
    assert.equal(saved.meta.versionId, "1");
    assert.equal((await read(page)).meta.versionId, meta.versionId);
    console.log("Agent first save survived a competing first browser save");
  } finally {
    assert((await fetch(tokens + "/" + grant.id + "/revoke", {method:"POST", headers})).ok);
  }
};
