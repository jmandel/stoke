// Issue counters and the denormalized involved-person list are computed by
// the server. Exercise both through HTTP against the disposable capacity DB.
import assert from "node:assert/strict";

function answers(fields: any[], defaults: any[] = [], summary: string, description: string): any[] {
  const rows: any[] = [];
  for (const field of fields) {
    const { linkId, text } = field;
    const existing = defaults.find((d) => d.linkId === linkId);
    if (field.type === "group") {
      const item = answers(field.item ?? [], existing?.item, summary, description);
      if (item.length) rows.push({ linkId, text, item });
    } else if (existing?.answer?.length) rows.push(existing);
    else if (field.required || linkId === "summary" || linkId === "description") {
      const fallback =
        field.type === "boolean"
          ? { valueBoolean: true }
          : field.type === "integer"
          ? { valueInteger: 1 }
          : field.type === "url"
          ? { valueUri: "https://example.org/" }
          : { valueString: linkId === "summary" ? summary : linkId === "description" ? description : "Concurrent creation test" };
      rows.push({ linkId, text, answer: [field.answerOption?.[0] ?? fallback] });
    }
  }
  return rows;
}

export function issueSubmission(form: any, sample?: {summary: string; description: string}) {
  const resource = (kind: string) =>
    form.parameter.find((p: any) => p.resource?.resourceType === kind).resource;
  const template = resource("QuestionnaireResponse");
  const fields = resource("Questionnaire").item;
  const id = crypto.randomUUID();
  return {
    resourceType: "Parameters",
    parameter: [
      { name: "tracker", valueString: "FHIR" },
      { name: "space", valueString: "FMG" },
      { name: "requestId", valueString: id },
      {
        name: "questionnaireResponse",
        resource: { ...template, item: answers(fields, template.item,
          sample?.summary ?? "Concurrent issue " + id, sample?.description ?? "Concurrent creation test") },
      },
    ],
  };
}

export async function contentionCheck(workers: string[]) {
  assert.deepEqual(workers, ["http://127.0.0.1:18179", "http://127.0.0.1:18180"].slice(0, workers.length));
  const n = process.argv.includes("--burst") ? 24 : 12;
  async function request(i: number, path: string, body?: any, key?: string, worker = i) {
    const start = performance.now();
    const r = await fetch(workers[worker % workers.length] + "/fhir/" + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        ...(key ? { "idempotency-key": key } : {}),
        "content-type": "application/fhir+json",
        "x-stoke-acting-as": "load-reader-" + i,
      },
      body: body && JSON.stringify(body),
    });
    return {
      status: r.status,
      ok: r.ok,
      value: (await r.json()) as any,
      ms: Math.round(performance.now() - start),
    };
  }
  const forms = await request(0, "Task/$populate?tracker=FHIR&space=FMG");
  assert(forms.ok, "populate " + forms.status);
  const posts = Array.from({ length: n }, () => issueSubmission(forms.value));
  function report(label: string, results: Awaited<ReturnType<typeof request>>[]) {
    console.log(
      JSON.stringify({ label, status: results.map((r) => r.status), ms: results.map((r) => r.ms) })
    );
  }
  const created = await Promise.all(posts.map((p, i) => request(i, "Task/$create", p)));
  report("issue", created);
  const success = created.filter((r) => r.ok);
  assert(success.length, "Every create failed");
  const ref = "Task/" + success[0].value.id;
  const bodies = posts.map((_, i) => ({
    resourceType: "Communication",
    status: "completed",
    partOf: [{ reference: ref }],
    payload: [{ contentString: "Concurrent response " + i }],
  }));
  const keys = posts.map(() => crypto.randomUUID());
  const comments = await Promise.all(
    bodies.map((body, i) => request(20 + i, "Communication", body, keys[i]))
  );
  report("comment", comments);
  const repeated = await request(20, "Communication", bodies[0], keys[0], 1);
  assert.equal(repeated.status, 201);
  assert.equal(repeated.value.id, comments[0].value.id);
  assert.equal((await request(20, "Communication", bodies[1], keys[0])).status, 409);
  const found = await request(0, "Communication?part-of=" + ref + "&_count=50");
  assert(found.ok);
  assert.equal(found.value.entry.length, comments.filter((c) => c.ok).length);
  const numbers = success
    .map((r) => Number(r.value.identifier[0].value.replace(/^FHIR-/, "")))
    .sort((a, b) => a - b);
  assert.deepEqual(
    numbers,
    Array.from({ length: n }, (_, i) => numbers[0] + i)
  );
  assert(comments.every((c) => c.ok));
  const involved = await request(0, ref);
  for (const [i, c] of comments.entries()) {
    assert.equal(c.value.sender.reference, "Practitioner/load-reader-" + (20 + i));
    assert(
      involved.value.extension.some((e: any) => e.valueReference?.reference === c.value.sender.reference)
    );
  }
  const stale = await request(0, "", {
    resourceType: "Bundle",
    type: "transaction",
    entry: [
      {
        request: { method: "PUT", url: ref, ifMatch: 'W/"' + success[0].value.meta.versionId + '"' },
        resource: success[0].value,
      },
    ],
  });
  assert([409, 412].includes(stale.status), "stale client update was not rejected: " + stale.status);
  assert.equal((await request(0, ref)).value.meta.versionId, involved.value.meta.versionId);
  const replay = await request(0, "Task/$create", posts[0]);
  assert.equal(replay.value.id, created[0].value.id);
}
