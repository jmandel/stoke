const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
module.exports = async function attendance(root) {
  const path = root + "/fhir/Questionnaire/wgm-fhiri";
  const q = await (await fetch(path)).json();
  const canonical = q.url + "|" + q.version;
  const subject = "Practitioner/sam";
  const id =
    "visit-" +
    createHash("sha256")
      .update(canonical + "|" + subject)
      .digest("hex")
      .slice(0, 48);
  const key = "QuestionnaireResponse/" + id;
  const person = { "x-stoke-acting-as": "sam" };
  let auth = person;
  if (!process.argv.includes("--mixed")) {
    const issued = await fetch(root + "/auth/agent-tokens", {
      method: "POST",
      headers: { ...person, "content-type": "application/json" },
      body: JSON.stringify({ label: "Attendance", scope: "form:" + q.url, expiresInDays: 1 }),
    });
    assert.equal(issued.status, 201, await issued.clone().text());
    auth = { authorization: "Bearer " + (await issued.json()).token };
  }
  const group = q.item[0],
    mark = group.item[0];
  async function save(note, version) {
    const body = {
      resourceType: "QuestionnaireResponse",
      id,
      subject: { reference: subject },
      questionnaire: canonical,
      status: "in-progress",
      item: [
        {
          linkId: group.linkId,
          item: [
            { linkId: mark.linkId, answer: [mark.answerOption.find((o) => o.valueCoding.code === "partial")] },
            { linkId: group.item[1].linkId, answer: [{ valueString: note }] },
          ],
        },
      ],
    };
    const result = await fetch(root + "/fhir/" + key, {
      method: "PUT",
      headers: {
        ...auth,
        "content-type": "application/fhir+json",
        ...(version ? { "if-match": 'W/"' + version + '"' } : { "if-none-match": "*" }),
      },
      body: JSON.stringify(body),
    });
    assert(result.ok, await result.text());
  }
  await save("Joined 10:15");
  return { key, save };
};
