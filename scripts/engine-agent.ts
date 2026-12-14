// Standalone rehearsal client. The scoped credential and issue are supplied
// by the harness. The only other inputs are facts from a synthetic motion.
import { strict as assert } from "node:assert";

export async function prepareVote(
  base: string,
  task: string,
  agent: Record<string, string>
) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/fhir\/$/);
  assert.match(task, /^Task\/[A-Za-z0-9.-]+$/);
  const get = async (path: string) => {
    const result = await fetch(base + path, {
      headers: agent,
      redirect: "error",
    });
    assert.equal(result.status, 200, path);
    return result;
  };
  const cs: any = await (await get("metadata")).json();
  const ops = cs.rest[0].resource.find((r: any) => r.type === "Task").operation;
  for (const code of ["populate", "validate-transition", "transition", "or"]) {
    const ref = ops.find((op: any) => op.name === code).definition;
    const definition = cs.contained.find((def: any) => "#" + def.id === ref);
    assert.equal(definition.code, code);
    assert.equal(definition.affectsState, code === "transition");
  }
  const current = await get(task);
  const version = current.headers.get("etag");
  assert(version);
  const issue: any = await current.json();
  const branch = "Task?_id=" + issue.id;
  const list: any = await (
    await get("Task/$or?" + new URLSearchParams({ branch }))
  ).json();
  assert.equal(list.total, 1);
  assert.equal(list.entry[0].resource.id, issue.id);
  const move = "resolve-change";
  const params: any = await (
    await get(task + "/$populate?transition=" + move)
  ).json();
  const part = (name: string) =>
    params.parameter.find((p: any) => p.name === name).resource;
  const form = part("questionnaire"),
    draft = part("response");
  assert.equal(draft.subject.reference, task);
  assert.equal(draft.questionnaire, form.url + "|" + form.version);
  const answers = new Map<string, object>(
    Object.entries({
      resolution: { valueCoding: { code: "persuasive" } },
      resolutiondescription: { valueString: "Include a time zone." },
      changecategory: { valueString: "Correction" },
      changeimpact: { valueString: "Non-substantive" },
      votemover: { valueString: "Sam Park" },
      voteseconder: { valueString: "Drew Vale" },
      votefor: { valueInteger: 7 },
      voteagainst: { valueInteger: 1 },
      voteabstain: { valueInteger: 0 },
      votedate: { valueDate: "2026-11-02" },
    })
  );
  type Item = { linkId: string } & ({ item: Item[] } | { answer: object[] });
  function fill(items: any[]): Item[] {
    return items.flatMap<Item>((q: any) => {
      const { linkId } = q;
      if (q.type === "group") return [{ linkId, item: fill(q.item) }];
      const input: any = answers.get(linkId);
      if (!input) return [];
      answers.delete(linkId);
      const match = q.answerOption?.find((o: any) =>
        input.valueCoding
          ? o.valueCoding?.code === input.valueCoding.code
          : o.valueString === input.valueString
      );
      if (q.type === "choice") assert(match, linkId);
      return [{ linkId, answer: [match ?? input] }];
    });
  }
  const qr = { ...draft, status: "completed", item: fill(form.item) };
  assert.equal(answers.size, 0);
  const body = JSON.stringify({
    resourceType: "Parameters",
    parameter: [
      { name: "transition", valueCode: move },
      { name: "questionnaireResponse", resource: qr },
    ],
  });
  const key = crypto.randomUUID();
  return (preview: boolean, headers = agent) =>
    fetch(base + task + (preview ? "/$validate-transition" : "/$transition"), {
      method: "POST",
      redirect: "error",
      body,
      headers: {
        ...headers,
        "content-type": "application/fhir+json",
        "if-match": version,
        "idempotency-key": key,
      },
    });
}
