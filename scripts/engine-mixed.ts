import { prepareVote } from "./engine-agent";
import { spaceToGroup } from "../src/model";
import { pageComposition } from "../src/wiki/model";
import { strict as assert } from "node:assert";
import type { SQL } from "bun";
import { authorityScope, policyResource } from "../src/engine/access";
import { transaction } from "../src/engine/commit";
import { workbenchSeed } from "./engine-workbench";

export function mixedFixture(seed: any[]) {
  workbenchSeed(seed);
  seed.push({
    resourceType: "Practitioner",
    id: "steward",
    name: [{ text: "Policy Steward" }],
  });
  const group = (active: boolean) => ({
    resourceType: "Group",
    id: "committee",
    type: "practitioner",
    actual: true,
    active,
    member: [{ entity: { reference: "Practitioner/drew" } }],
  });
  const rule = policyResource({
    scope: "restricted",
    id: "restricted-policy",
    root: "Basic/tracker-cda",
    readers: [{ kind: "group", reference: "Group/committee" }],
    managers: ["Practitioner/steward"],
  });
  seed.push({
    resourceType: "Practitioner",
    id: "guest",
    name: [{ text: "Agenda Guest" }],
  });
  const pages = [
    spaceToGroup({
      id: "panel",
      key: "PANEL",
      name: "Working panel",
      members: ["drew"],
      trackers: [],
      description: "",
      color: "#555555",
    }),
    pageComposition({
      id: "panel-agenda",
      space: "panel",
      author: "drew",
      title: "Panel agenda",
      home: true,
      date: "2026-11-02T14:00:00Z",
      sections: [
        {
          markdown:
            "![Panel diagram](/fhir/Binary/panel-diagram)\n\n[Appendix.txt](/fhir/Binary/agenda-file)",
        },
        { markdown: "```issues\ndone = false\nshow key, summary\n```" },
      ],
    }),
  ];
  const panel = policyResource({
    scope: "panel",
    id: "panel-policy",
    root: "Group/panel",
    readers: [
      { kind: "group", reference: "Group/committee" },
      { kind: "person", reference: "Practitioner/guest" },
    ],
    managers: ["Practitioner/steward"],
  });
  // Do not advertise the restricted tracker from the public space.
  const space = seed.find(
    (r) => r.resourceType === "Group" && r.id === "community"
  );
  space.extension = space.extension.filter(
    (e: any) => e.valueReference?.reference !== "Basic/tracker-cda"
  );
  return {
    records: [
      ...seed.map((resource) => ({
        resource,
        scope:
          resource.id === "tracker-cda" || resource.id?.startsWith("work-cda-")
            ? "restricted"
            : "public",
      })),
      ...pages.map((resource) => ({ resource, scope: "panel" })),
      ...[rule, panel, group(true)].map((resource) => ({
        resource,
        scope: authorityScope,
      })),
    ],
    async check(root: string, db: SQL) {
      const drew = { "x-stoke-acting-as": "drew" };
      const sam = { "x-stoke-acting-as": "sam" };
      const tokens = root + "/auth/agent-tokens";
      const issueToken = (headers: Record<string, string>, id: string) =>
        fetch(tokens, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            label: "Committee scribe",
            scope: "issue:" + id,
            expiresInDays: 1,
          }),
        });
      assert.equal((await issueToken(sam, "work-cda-1")).status, 400);
      const issued = await issueToken(drew, "work-cda-1");
      assert.equal(issued.status, 201);
      const grant: any = await issued.json();
      const agent = { authorization: "Bearer " + grant.token };
      const mine: any = await (await fetch(tokens, { headers: drew })).json();
      assert.equal(mine.tokens.length, 1);
      assert(!JSON.stringify(mine).includes("secretHash"));
      assert.equal(
        ((await (await fetch(tokens, { headers: sam })).json()) as any).tokens
          .length,
        0
      );
      const base = root + "/fhir/";
      const get = (path: string, headers: Record<string, string> = {}) =>
        fetch(base + path, { headers });
      const attachment = "Binary/agenda-file";
      assert.equal(
        await (await get(attachment, drew)).text(),
        "Private appendix"
      );
      assert.equal((await get(attachment, agent)).status, 404);
      assert.equal(
        (await get(attachment, { ...sam, "if-none-match": 'W/"1"' })).status,
        404
      );
      const hydrated: any = await (
        await get(attachment, { ...drew, accept: "application/fhir+json" })
      ).json();
      assert.equal(
        Buffer.from(hydrated.data, "base64").toString(),
        "Private appendix"
      );
      const outline = "Group/panel/$outline";
      const render = "Composition/panel-agenda/$render";
      const rows = await get(outline, drew);
      assert.equal(rows.status, 200, await rows.clone().text());
      assert.deepEqual(
        ((await rows.json()) as any[]).map((r) => r.title),
        ["Panel agenda"]
      );
      const result = await get(render, drew);
      assert.equal(result.status, 200, await result.clone().text());
      const content = await result.text();
      assert.match(content, /Review example CDA-/);
      const summary = (text: string) =>
        JSON.parse(text)
          .parameter.find((p: any) => p.name === "embed")
          .part.find((p: any) => p.name === "total").valueInteger;
      assert.equal(summary(content), 30);
      const guest = await get(render, { "x-stoke-acting-as": "guest" });
      const limited = await guest.text();
      assert.equal(guest.status, 200);
      assert.match(limited, /Review example FHIR-2/);
      assert.doesNotMatch(limited, /CDA|tracker-cda/);
      assert.equal(summary(limited), 2);
      for (const path of [outline, render, "Composition/panel-agenda"]) {
        assert.equal((await get(path, sam)).status, 404);
        assert.equal((await get(path)).status, 404);
      }
      const task = "Task/work-cda-1";
      const search = async (headers: Record<string, string>, total: number) => {
        const response = await get("Task?_count=1", headers);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("cache-control") ?? "", /no-store/);
        const data: any = await response.json();
        assert.equal(data.total, total);
        const next = new URL(
          data.link.find((l: any) => l.relation === "next").url
        );
        assert.equal(next.origin, root);
        return next.href;
      };
      const cursor = await search(drew, 30);
      await search(sam, 2);
      await search({}, 2);
      await search(agent, 3);
      assert.equal((await get(task, agent)).status, 200);
      assert.equal((await get("Task/work-cda-2", agent)).status, 404);
      assert.equal((await get(task, sam)).status, 404);
      assert.equal((await get("Basic/" + grant.id, drew)).status, 404);
      assert.equal((await get("Basic/tracker-cda", drew)).status, 200);
      assert.equal((await get("Device/" + grant.device, drew)).status, 404);
      assert.equal(
        (await get("Basic/" + grant.id + "/_history", agent)).status,
        404
      );
      const post = await fetch(base + "Task/_search", {
        method: "POST",
        headers: drew,
        body: new URLSearchParams({ _summary: "count" }),
      });
      assert.equal(((await post.json()) as any).total, 30);
      const populate = task + "/$populate?transition=resolve-change";
      assert.equal((await get(populate, sam)).status, 404);
      const form = await get(populate, drew);
      assert.equal(form.status, 200);
      const discover = async (as?: Record<string, string>) =>
        (await get("metadata", as)).json();
      assert.deepEqual(await discover(), await discover(agent));
      const priorReceipts = process.argv.includes("--browser") ? 2 : 0;
      assert.equal((await db`select 1 from receipt`).length, priorReceipts);
      if (priorReceipts) {
        const key = "Task/work-fhir-2";
        const rows = await db`select key,version,body from revision
          where key=${key} or key like 'QuestionnaireResponse/%' or key like 'Provenance/%'`;
        const records = (type:string) => rows.filter((r:any) => r.key.startsWith(type+"/")).map((r:any)=>JSON.parse(r.body));
        const proofs = records("Provenance").filter((p:any)=>p.target.some((t:any)=>t.reference.startsWith(key+"/_history/")));
        assert.equal(records("Task").length,3);
        assert.equal(records("QuestionnaireResponse").filter((q:any)=>q.subject?.reference===key).length,2);
        assert.deepEqual(proofs.map((p:any)=>[p.target[0].reference,p.agent[0].who.reference]).sort(),[
          [key+"/_history/2","Practitioner/sam"],[key+"/_history/3","Practitioner/drew"]
        ]);
        assert.equal((await db`select 1 from outbox where key=${key}`).length,2);
      }
      const submit = await prepareVote(base, task, agent);
      assert.equal((await submit(true, drew)).status, 200);
      const preview = await submit(true);
      assert.equal(preview.status, 200, await preview.clone().text());
      assert.equal(
        ((await preview.json()) as any).resourceType,
        "OperationOutcome"
      );
      assert.equal((await get(task, drew)).headers.get("etag"), 'W/"1"');
      assert.equal((await db`select 1 from receipt`).length, priorReceipts);
      assert.equal(
        (await db`select 1 from outbox where key=${task}`).length,
        0
      );
      const watcher = process.argv.includes("--browser")
        ? Bun.spawn(["node", "scripts/engine-access-browser.cjs", root], {
            stdout: "pipe",
            stderr: "inherit",
          })
        : undefined;
      const lines = watcher?.stdout
        .pipeThrough(new TextDecoderStream())
        .getReader();
      async function milestone(expected: string) {
        if (!lines) return;
        const { value } = await lines.read();
        assert.equal(value?.trim(), expected);
        console.log("Live restricted issue", expected);
      }
      try {
        await milestone("ready");
        const decision = await submit(false);
        assert.equal(decision.status, 200, await decision.clone().text());
        assert.equal(decision.headers.get("etag"), 'W/"2"');
        assert.equal((await submit(false)).headers.get("etag"), 'W/"2"');
        const history: any = await (
          await get("Provenance?agent=Device/" + grant.device, drew)
        ).json();
        assert.equal(history.total, 1);
        assert.equal(
          history.entry[0].resource.agent[1].onBehalfOf.reference,
          "Practitioner/drew"
        );
        assert.equal((await get(task, sam)).status, 404);
        assert.equal((await get(task, agent)).headers.get("etag"), 'W/"2"');
        assert.equal((await get(task + "/_history/1", sam)).status, 404);
        assert.equal(
          (
            (await (
              await get("QuestionnaireResponse?subject=" + task, agent)
            ).json()) as any
          ).total,
          1
        );
        assert.equal(
          (
            (await (
              await get("QuestionnaireResponse?subject=" + task, sam)
            ).json()) as any
          ).total,
          0
        );
        await milestone("updated");
        await transaction(
          db,
          { scope: authorityScope, actor: "fixture" },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              {
                request: {
                  method: "PUT",
                  url: "Group/committee",
                  ifMatch: 'W/"1"',
                },
                resource: group(false),
              },
            ],
          }
        );
        assert.equal((await get(attachment, drew)).status, 404);
        assert.equal((await get(outline, drew)).status, 404);
        assert.equal((await get(render, drew)).status, 404);
        await search(drew, 2);
        await search(agent, 2);
        assert.equal((await get(task, drew)).status, 404);
        assert.equal((await submit(false)).status, 404);
        assert.equal(
          (
            await fetch(tokens + "/" + grant.id + "/revoke", {
              method: "POST",
              headers: drew,
            })
          ).status,
          200
        );
        assert.equal((await get(task, agent)).status, 401);

        assert.equal((await fetch(cursor, { headers: drew })).status, 410);
        await milestone("revoked");
        if (watcher) assert.equal(await watcher.exited, 0);
      } finally {
        if (watcher?.exitCode === null) watcher.kill();
      }
      console.log(
        "Scoped reads, posted search, issue delegation and membership revocation verified"
      );
    },
  };
}
