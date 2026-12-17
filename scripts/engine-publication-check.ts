// Rehearse writes through the demo proxy on the disposable imported capacity clone.
// Use synthetic pages. Only the size of the existing graph matters for this check.
import assert from "node:assert/strict";
import { operationSystem } from "../src/provenance";
import {
  compositionToPage,
  contentOf,
  draftComposition,
  pageComposition,
} from "../src/wiki/model";

export async function publicationCheck(origin: string) {
  assert.equal(origin, "http://127.0.0.1:18179");
  const samples: Record<string, number[]> = {};
  for (let i = 0; i < 5; i++) {
    const actor = "load-reader-" + i;
    const contributor = "load-reader-" + (i + 5);
    const id = "load-publish-" + crypto.randomUUID();
    const key = "Composition/" + id;
    async function request(
      step: string,
      method: string,
      path: string,
      body?: any,
      headers?: Record<string, string>
    ) {
      const start = performance.now();
      const reply = await fetch(origin + "/fhir/" + path, {
        method,
        redirect: "error",
        headers: {
          "x-stoke-acting-as": actor,
          "content-type": "application/fhir+json",
          ...headers,
        },
        body: body && JSON.stringify(body),
      });
      const text = await reply.text();
      const ms = Math.round(performance.now() - start);
      assert(
        reply.ok,
        step + " returned " + reply.status + " after " + ms + " ms"
      );
      (samples[step] ??= []).push(ms);
      return text && JSON.parse(text);
    }
    const page = await request(
      "create",
      "PUT",
      key,
      pageComposition({
        id,
        space: "cf-fmg",
        author: actor,
        title: "Rehearsal",
        sections: [{ markdown: "Meeting minutes" }],
      })
    );
    const content = contentOf(compositionToPage(page));
    let draft = await request(
      "save",
      "PUT",
      key + "-draft",
      draftComposition(page, { ...content, title: "Revised" }),
      { "x-stoke-acting-as": contributor }
    );
    const creation = await request("creation", "GET", "Provenance?target=" + key + "-draft/_history/1");
    assert.equal(creation.entry.length, 1);
    const first = creation.entry[0].resource;
    assert.equal(first.activity.coding.find((c: any) => c.system === operationSystem)?.code, "CREATE");
    assert.equal(first.agent[0].who.reference, "Practitioner/" + contributor);
    // Cross the old one-page boundary. Only the first save names the
    // contributor in its Provenance, and all later saves name the publisher.
    if (i === 0 && process.argv.includes("--long-draft")) {
      for (let n = 1; n <= 1000; n++) {
        draft = await request(
          "autosave", "PUT", key + "-draft",
          draftComposition(page, { ...content, title: n === 1000 ? "Revised" : "Revision " + n }, draft),
          { "if-match": 'W/"' + draft.meta.versionId + '"' }
        );
      }
      assert.equal(draft.meta.versionId, "1001");
    }
    const guard = { "if-match": 'W/"' + draft.meta.versionId + '"' };
    const published = await request(
      "publish",
      "POST",
      key + "/$publish",
      undefined,
      {
        ...guard,
        "x-stoke-page-version": page.meta.versionId,
      }
    );
    assert.equal(published.title, "Revised");
    assert.equal(published.meta.versionId, "2");
    const proof = await request(
      "proof",
      "GET",
      "Provenance?target=" + key + "/_history/2"
    );
    assert.equal(
      proof.entry[0].resource.entity[0].what.reference,
      key + "-draft/_history/" + draft.meta.versionId
    );
    assert.deepEqual(
      proof.entry[0].resource.agent.map((agent: any) => agent.who.reference),
      ["Practitioner/" + actor, "Practitioner/" + contributor]
    );
    const next = await request(
      "edit",
      "PUT",
      key + "-draft",
      draftComposition(published, { ...content, title: "Unpublished" }, draft),
      guard
    );
    await request("discard", "DELETE", key + "-draft", undefined, {
      "if-match": 'W/"' + next.meta.versionId + '"',
    });
    const evidence = await request("evidence", "GET", "Provenance?target=" + key + "-draft/_history/" + next.meta.versionId);
    // Discard targets the last live revision, as does the preceding edit.
    const at = (d: any) => key + "-draft/_history/" + d.meta.versionId;
    assert.deepEqual(
      evidence.entry.map(({resource}: any) => [
        resource.activity.coding.find((c: any) => c.system === operationSystem)?.code,
        resource.target[0].reference,
        resource.agent[0].who.reference,
      ]).sort(),
      [
        ["DELETE", at(next), "Practitioner/" + actor],
        ["UPDATE", at(next), "Practitioner/" + actor],
      ]
    );
    assert.equal((await request("read", "GET", key)).title, "Revised");
    assert.equal(
      (
        await request(
          "history",
          "GET",
          key + "-draft/_history/" + draft.meta.versionId
        )
      ).title,
      "Revised"
    );
    assert.equal(
      (await request("absent", "GET", "Composition?_id=" + id + "-draft")).entry
        ?.length ?? 0,
      0
    );
  }
  if (samples.autosave) {
    const { autosave, ...rest } = samples;
    console.log(JSON.stringify({ ...rest, autosaves: autosave.length, slowestSaveMs: Math.max(...autosave) }));
  } else console.log(JSON.stringify(samples));
  for (const [name, times] of Object.entries(samples))
    assert(Math.max(...times) < 2000, name + " exceeded two seconds");
}
