import {workspaceTransaction} from "../src/engine/publication";
// Local rehearsal only. A fresh database for each run. Legacy internal calls
// have public-only access. The mixed host reauthorizes scoped requests.
import { SQL } from "bun";
import { BinaryFiles } from "../src/engine/blobs";
import { mkdtemp, rm } from "node:fs/promises";
import { attachmentJourney } from "./engine-attachment";
import { Engine, initialize, seed } from "../src/engine/store";
import { transaction } from "../src/engine/commit";
import { parseResource, serializeResource } from "../src/engine/wire";
import { SearchError } from "../src/engine/query";
import { decisionFixtures } from "../src/engine/decisions";
import { strict as assert } from "node:assert";
import { wgmSeed, runWgm, waitForRehearsalProxy } from "./engine-wgm";
const mode = process.argv.slice(2);
const wgm = mode.includes("--wgm");
if (
  wgm &&
  (mode.length !== 2 ||
    mode[0] !== "--wgm" ||
    !["pair", "community", "sustained", "quarter"].includes(mode[1]))
)
  throw Error("Use --wgm pair, community, sustained or quarter");
const dsn = new URL(process.env.ENGINE_TEST_DB!);
if (dsn.hostname !== "127.0.0.1")
  throw Error("Expected ephemeral test database");
dsn.pathname = "/journey_" + crypto.randomUUID().replaceAll("-", "");
const admin = new SQL(process.env.ENGINE_TEST_DB!);
await admin.unsafe("create database " + dsn.pathname.slice(1));
await admin.close();
const db = new SQL(dsn.href);
await initialize(db);
const fixture = await decisionFixtures();
if (wgm) wgmSeed(fixture.seed);
const pepper = crypto.randomUUID();
if (mode.includes("--wiki") || mode.includes("--restart")) {
  const { wikiSeed } = await import("./engine-wiki");
  fixture.seed.push(...wikiSeed());
}
const mixed = mode.includes("--mixed")
  ? (await import("./engine-mixed")).mixedFixture(fixture.seed)
  : undefined;
if (!mixed && mode.includes("--workbench")) {
  const { workbenchSeed } = await import("./engine-workbench");
  workbenchSeed(fixture.seed);
}
await seed(
  db,
  mixed?.records ?? fixture.seed.map((resource) => ({ resource, scope: "public" }))
);
const directory = await mkdtemp(process.env.TMPDIR! + "/objects-");
const files = new BinaryFiles(directory);
if (mixed) {
  const binary={resourceType:"Binary",id:"agenda-file",contentType:"text/plain",
    securityContext:{reference:"Composition/panel-agenda"},data:Buffer.from("Private appendix").toString("base64")};
  const diagram={...binary,id:"panel-diagram",contentType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="};
  await transaction(db,{scope:"panel",actor:"fixture",files},{
    resourceType:"Bundle",type:"transaction",entry:[binary,diagram].map(resource=>({resource,request:{method:"PUT",url:"Binary/"+resource.id}}))
  });
}
const access = { actor: "public", epoch: "1", scopes: ["public"] };
const headers = { "content-type": "application/fhir+json" };
let engine: Engine;
const backend = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/fhir\/?/, "");
    try {
      if (req.method === "POST" && !path) {
        const input = parseResource(await req.text());
        const result = await workspaceTransaction(
          db,
          { actor: "synthetic-proxy", scope: "public", files },
          input
        );
        return new Response(serializeResource(result), { headers });
      }
      if (req.method === "PUT") {
        const input = parseResource(await req.text());
        const result = await transaction(
          db,
          { actor: "synthetic-proxy", scope: "public", files },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              {
                resource: input,
                request: {
                  method: "PUT",
                  url: path,
                  ifMatch: req.headers.get("if-match") ?? undefined,
                },
              },
            ],
          }
        );
        const e = result.entry[0];
        return new Response(serializeResource(e.resource), {
          status: parseInt(e.response.status),
          headers: { ...headers, etag: e.response.etag },
        });
      }
      if (req.method === "GET" && path.includes("/"))
        url.searchParams.delete("_elements");
      const r = await engine.handle(new Request(url, req), access);
      if (!r.ok && r.status !== 404)
        console.error(path, url.search, r.status, await r.clone().text());
      return r;
    } catch (err) {
      console.error(path, err);
      return Response.json(
        {
          resourceType: "OperationOutcome",
          issue: [
            {
              severity: "error",
              code: "processing",
              diagnostics: "Rehearsal request failed",
            },
          ],
        },
        { headers, status: err instanceof SearchError ? err.status : 500 }
      );
    }
  },
});
engine = new Engine(db, backend.url.origin + "/fhir", files);
// The guarded load driver only admits a dedicated local proxy on this port.
const placeholder = Bun.serve({
  hostname: "127.0.0.1",
  port: wgm ? 18880 : 0,
  fetch: () => new Response(),
});
const port = placeholder.port!;
const root = placeholder.url.origin;
await placeholder.stop(true);
const launch = () => Bun.spawn([process.execPath, "--no-env-file", "server.ts"], {
  stdout: wgm ? "pipe" : "inherit",
  stderr: "inherit",
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    STOKE_DEMO: "1",
    STOKE_KEEP_DRAFT_HISTORY: "1",
    STOKE_ENGINE_REHEARSAL: dsn.href,
    STOKE_DEMO_BIND: "127.0.0.1",
    STOKE_BINARY_SWEEP: "off",
    PORT: String(port),
    PUBLIC_URL: root,
    FHIR_UPSTREAM: engine.base,
    SESSION_SECRET: pepper,
    ...(mixed ? { STOKE_ENGINE_MIXED: "1", STOKE_ENGINE_OBJECTS: directory } : {}),
  },
});
let child = launch();
async function ready() {
  if (wgm) await waitForRehearsalProxy(child, engine.base);
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw Error("Proxy exited");
    if (
      await fetch(root + "/auth/me")
        .then((r) => r.ok)
        .catch(() => false)
    )
      return;
    await Bun.sleep(100);
  }
  throw Error("Proxy did not become ready");
}
try {
  await ready();
  if (mode.includes("--restart")) {
    const test = Bun.spawn(["node", "scripts/engine-restart.cjs", root], {
      stdout: "pipe", stdin: "pipe", stderr: "inherit",
    });
    try {
      const output = test.stdout.getReader();
      const line = await output.read();
      assert.equal(new TextDecoder().decode(line.value).trim(), "restart");
      child.kill("SIGKILL");
      await child.exited;
      child = launch();
      await ready();
      test.stdin.write("ready\n");
      await test.stdin.end();
      assert.equal(await test.exited, 0);
    } finally {
      if (test.exitCode === null) test.kill();
    }
  }
  const get = async (path: string) => {
    const r = await fetch(root + "/fhir/" + path);
    if (!r.ok) throw Error(path + " " + r.status + " " + (await r.text()));
    return (await r.json()) as any;
  };
  const current = await get("Task/feedback");
  assert.equal(current.meta.versionId, "1");
  if (process.argv.includes("--browser")) {
    const run = Bun.spawn(
      ["node", "scripts/engine-browser.cjs", root, ...process.argv.slice(2)],
      {
        stdout: "inherit",
        stderr: "inherit",
      }
    );
    assert.equal(await run.exited, 0);
  }
  if (wgm) {
    await runWgm(child, mode[1]);
  } else if (process.argv.includes("--serve")) {
    console.log("Disposable workspace ready", root);
    await child.exited;
  } else if (mixed) {
    await mixed.check(root,db);
  } else {
    await attachmentJourney(root,db);
    const acting = {
      "content-type": "application/json",
      "x-stoke-acting-as": "drew",
    };
    const tokenResponse = await fetch(root + "/auth/agent-tokens", {
      method: "POST",
      headers: acting,
      body: JSON.stringify({
        label: "Engine rehearsal",
        scope: "issue:feedback",
        expiresInDays: 1,
      }),
    });
    assert.equal(tokenResponse.status, 201);
    const grant: any = await tokenResponse.json();
    const agent = { authorization: "Bearer " + grant.token };
    let replay: (() => Promise<Response>) | undefined;
    for (const step of [
      fixture.submissions.change,
      fixture.submissions.reopen,
      fixture.submissions.revote,
    ]) {
      const { expected, bundle, actor } = step;
      const qr = bundle.entry[1].resource;
      const submit = () =>
        fetch(root + "/fhir/Task/feedback/$transition", {
          method: "POST",
          headers: {
            ...headers,
            ...(step.device
              ? agent
              : { "x-stoke-acting-as": actor.split("/")[1] }),
            "if-match": bundle.entry[0].request.ifMatch,
            "idempotency-key": step.key,
          },
          body: JSON.stringify({
            transition: expected.transition,
            questionnaireResponse: {
              resourceType: "QuestionnaireResponse",
              status: "completed",
              questionnaire: qr.questionnaire,
              item: qr.item,
            },
          }),
        });
      if (step.device) {
        replay = submit;
        const denied = await fetch(root + "/fhir/Task/unrelated/$transition", {
          method: "POST",
          headers: { ...headers, ...agent, "if-match": 'W/"1"' },
          body: JSON.stringify({
            transition: expected.transition,
            questionnaireResponse: qr,
          }),
        });
        assert.equal(denied.status, 403);
      }
      const result = await submit();
      if (!result.ok) throw Error(result.status + " " + (await result.text()));
      const retry = await submit();
      assert.equal(retry.status, 200);
      assert.equal(retry.headers.get("etag"), result.headers.get("etag"));
      assert.deepEqual(await retry.json(), await result.json());
      const latest = await get("Task/feedback");
      assert.equal(latest.meta.versionId, expected.versions[0]);
      assert.equal(latest.status, expected.taskStatus);
      console.log(expected.transition, latest.meta.versionId, latest.status);
    }
    assert.equal(
      (
        await fetch(root + "/auth/agent-tokens/" + grant.id + "/revoke", {
          method: "POST",
          headers: acting,
        })
      ).status,
      200
    );
    assert.equal(
      (await fetch(root + "/fhir/Task/feedback", { headers: agent })).status,
      401
    );
    assert.ok(replay);
    assert.equal((await replay()).status, 401);
    assert.equal((await get("Task/feedback/_history")).total, 4);
    const proofs =
      await db`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
      where r.kind='Provenance' and v.body::jsonb->'target' @> '[{"reference":"Task/feedback/_history/4"}]'::jsonb`;
    assert.equal(proofs.length, 1);
    const proof = parseResource(proofs[0].body);
    assert.equal(proof.agent[0].who.reference, "Practitioner/drew");
    assert.equal(proof.agent[1].onBehalfOf.reference, "Practitioner/drew");
    assert.match(proof.agent[1].who.reference, /^Device\//);
    console.log(
      "Verified three idempotent HTTP decisions, actor and device, scope denial and revoked replay"
    );
    assert.equal(
      (await get("QuestionnaireResponse?subject=Task/feedback")).total,
      3
    );
  }
} finally {
  child.kill();
  await child.exited;
  await backend.stop(true);
  await db.close();
  await rm(directory,{recursive:true,force:true});
}
