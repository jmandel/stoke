import { membershipRoster } from "../src/community/membership";
import { capacitySystem } from "../src/profileMembership";
import { policyResource } from "../src/engine/access";
import { CREDITED_AUTHOR, demoDefaultTag } from "../src/model";
import { testStewardEnvironment, testStewardCookies } from "./engine-test-identity";
import {startBridge} from "./engine-bridge";
import {workspaceTransaction} from "../src/engine/publication";
// Local rehearsal only. A fresh database for each run. Legacy internal calls
// have public-only access. The mixed host reauthorizes scoped requests.
import { SQL } from "bun";
import { taskToIssue } from "../src/model";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { digest } from "./community-resources";
import { attachmentJourney } from "./engine-attachment";
import { Engine, initialize, seed } from "../src/engine/store";
import { transaction } from "../src/engine/commit";
import { parseResource, serializeResource } from "../src/engine/wire";
import { parametersFor } from "../src/engine/metadata";
import { SearchError } from "../src/engine/query";
import { decisionFixtures } from "../src/engine/decisions";
import { strict as assert } from "node:assert";
import { wgmSeed, runWgm, waitForRehearsalProxy } from "./engine-wgm";
import { pageFormJourney, pageFormSeed } from "./engine-page-form";
const mode = process.argv.slice(2);
const collectionBrowser = mode.includes("--collection-browser");
const pageFormBrowser = mode.includes("--page-form-browser");
const sessionBrowser = pageFormBrowser || mode.includes("--session-browser");
const pageForm = pageFormBrowser || mode.includes("--page-form");
// The authoring journeys need the scoped account switcher and two issue pages.
const contacts = mode.includes("--contacts");
const communityJourney = mode.includes("--community-journey");
const communityIntake = mode.includes("--community-intake");
const protectedTracker = communityJourney || communityIntake || mode.includes("--community-decision");
if (protectedTracker && (!parametersFor("Task").some(p => p.code === "responsible-unit") ||
    !parametersFor("Group").some(p => p.code === "home-unit")))
  throw Error("Community journeys require the placement search catalog (Task.responsible-unit and Group.home-unit)");
const routing = protectedTracker || mode.includes("--routing") || mode.includes("--routing-agent");
if ((routing || contacts || mode.includes("--journeys")) && !mode.includes("--mixed")) mode.push("--mixed");
const wgm = mode.includes("--wgm");
if (
  wgm &&
  (mode.length !== 2 ||
    mode[0] !== "--wgm" ||
    !["pair", "community", "distinct", "sustained", "quarter"].includes(mode[1]))
)
  throw Error("Use --wgm pair, community, distinct, sustained or quarter");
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
if (mode.includes("--journeys")) {
  fixture.seed.push({
    resourceType: "Communication", id: "imported", status: "completed",
    partOf: [{ reference: "Task/feedback" }], sent: "2025-01-01T00:00:00Z",
    sender: { reference: "Practitioner/drew" },
    extension: [{ url: CREDITED_AUTHOR, valueReference: { reference: "Practitioner/sam" } }],
    payload: [{ contentString: "Imported discussion" }],
  });
}
const pepper = crypto.randomUUID();
if (collectionBrowser || sessionBrowser || mode.includes("--wiki") || mode.includes("--restart")) {
  const { wikiSeed } = await import("./engine-wiki");
  fixture.seed.push(...wikiSeed());
}
const ballots = mode.includes("--ballots");
if (ballots) {
  const { ballotAccessSeed } = await import("./engine-ballot-access");
  fixture.seed.push(...ballotAccessSeed());
}
if (ballots || mode.includes("--admin")) {
  fixture.seed.push({resourceType:"Practitioner",id:"u-you",name:[{text:"Demo User"}],meta:{tag:[demoDefaultTag]}});
}
const mixed = mode.includes("--mixed")
  ? (await import("./engine-mixed")).mixedFixture(fixture.seed,ballots)
  : undefined;
if (contacts) {
  const actor = "Practitioner/gh-admin", scope = "reported-roles";
  mixed!.records.push({
    scope: "authority", resource: { resourceType: "Group", id: membershipRoster.slice(6), active: true,
      actual: true, type: "practitioner", member: [{ entity: { reference: actor } }] },
  }, {
    scope: "authority", resource: policyResource({
      id: "reported-roles", root: "Group/reports", managers: [actor], scope,
      readers: [{ kind: "person", reference: actor }],
    }),
  }, {
    scope, resource: { resourceType: "Group", id: "reports", actual: true, type: "person" },
  }, {
    scope, resource: { resourceType: "Organization", id: "issuer", name: "Recognition Council" },
  }, ...["lakeview", "northstar"].map(id => ({
    scope, resource: {
      resourceType: "OrganizationAffiliation", id, active: true,
      meta: { tag: [{ system: capacitySystem, code: "self-reported" }] },
      organization: { reference: "Organization/issuer" }, participatingOrganization: { reference: "Organization/" + id },
      code: [{ text: "Member organization" }], period: { start: "2015-01-01" },
    },
  })), {
    scope: "public", resource: { resourceType: "Practitioner", id: "gh-admin", active: true, name: [{ text: "Test steward" }] },
  }, {
    scope: "public", resource: { resourceType: "Organization", id: "lakeview", active: true, name: "Lakeview Health" },
  }, {
    scope: "public", resource: { resourceType: "Organization", id: "northstar", active: true, name: "Northstar Clinic" },
  }, {
    scope: "public", resource: { resourceType: "Organization", id: "cedar", active: true, name: "Cedar Labs" },
  });
}
const grants: { scope: string; resource: any }[] = [];
if (routing) (await import("./engine-routing")).seedRouting(mixed!.records, protectedTracker, communityIntake,
  communityIntake ? grants : undefined);
if (communityIntake) {
  const { intakePolicy } = await import("../src/community/intake");
  const { editPolicy } = await import("../src/community/authority");
  grants.push({scope:"authority", resource:editPolicy({
    id:"edit-fhir", tracker:"Basic/tracker-fhir", editors:["Practitioner/drew"],
  })});
  // Both chairs can triage but only Drew may file. Guest has neither right.
  grants.push({scope:"authority", resource:intakePolicy("Basic/tracker-fhir", ["Practitioner/drew"])});
}
if (!mixed && mode.includes("--workbench")) {
  const { workbenchSeed } = await import("./engine-workbench");
  workbenchSeed(fixture.seed);
}
// Exercise the actual installation path for the tracker rules and chair
// appointments in the intake browser journey. Seed only the workspace itself.
const records = mixed?.records ?? fixture.seed.map((resource) => ({ resource, scope: "public" }));
if (ballots || mode.includes("--admin")) {
  const { previewAdmin, operatorRoster } = await import("./engine-preview-admin");
  if (ballots) records.push({scope: "public", resource: previewAdmin});
  records.push({scope: "authority", resource: operatorRoster(ballots)});
}
if (pageForm || collectionBrowser) records.push(...pageFormSeed(!!mixed));
if (sessionBrowser) records.push(...(await import("./engine-session-proposal")).sessionProposalSeed());
await seed(db, records);
if (communityIntake) {
  const { provisionDecisions } = await import("./engine-decision-provision");
  const entry = grants.map(({resource}) => ({ resource, request: {
    method: "PUT", url: resource.resourceType + "/" + resource.id, ifNoneMatch: "*",
  } }));
  await provisionDecisions(db, "Practitioner/drew",
    JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }), false);
}
if (contacts) {
  const install = Bun.spawn([process.execPath, "--no-env-file", "scripts/engine-account-provision.ts"], {
    stdin: "pipe", stderr: "inherit", stdout: "inherit",
    env: { STOKE_ENGINE_REHEARSAL: dsn.href, STOKE_IDENTITY_BINDINGS: testStewardEnvironment.STOKE_IDENTITY_BINDINGS },
  });
  install.stdin.write(JSON.stringify({
    stewards: ["gh-admin"], identityReview: true,
    employments: [
      { id: "job-05", person: "drew", organization: "northstar", start: "2012-04-01", end: "2017-12-31",
        email: "historical@example.invalid" },
      { id: "job-12", person: "drew", organization: "cedar", start: "2018-01-01", active: false,
        email: "inactive@example.invalid" },
      { id: "job-17", person: "drew", organization: "lakeview", start: "2019-05-01", email: "drew@lakeview.example.invalid" },
      { id: "job-24", person: "drew", organization: "northstar", start: "2024-07-01", end: "2035-06-30",
        email: "drew@northstar.example.invalid" },
      { id: "job-35", person: "drew", organization: "cedar", start: "2035-07-01",
        email: "future@example.invalid" },
    ],
  }));
  await install.stdin.end();
  assert.equal(await install.exited, 0);
}
const workspace = await mkdtemp(process.env.TMPDIR! + "/workspace-");
if (mixed) {
  const binary={resourceType:"Binary",id:"agenda-file",contentType:"text/plain",
    securityContext:{reference:"Composition/panel-agenda"},data:Buffer.from("Private appendix").toString("base64")};
  const diagram={...binary,id:"panel-diagram",contentType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="};
  await transaction(db,{scope:"panel",actor:"fixture"},{
    resourceType:"Bundle",type:"transaction",entry:[binary,diagram].map(resource=>({resource,request:{method:"PUT",url:"Binary/"+resource.id}}))
  });
}
const headers = { "content-type": "application/fhir+json" };
// The guarded load driver only admits a dedicated local proxy on this port.
const placeholder = Bun.serve({
  hostname: "127.0.0.1",
  port: wgm ? 18880 : 0,
  fetch: () => new Response(),
});
const port = placeholder.port!;
const root = placeholder.url.origin;
await placeholder.stop(true);
// Use the exact deployment archive for application + native bridge. Keep
// test fixtures and the browser driver outside the packaged application.
const release = process.env.STOKE_TEST_RELEASE;
const app = resolve(workspace, "app");
const build = release ? digest(release) : undefined;
if (release) {
  assert(!wgm && !mode.includes("--dev"), "Use the workspace bridge for WGM and dev tests");
  await mkdir(app);
  execFileSync("tar", ["-xf", resolve(release), "-C", app]);
  await mkdir(resolve(app, "data"));
  await symlink(resolve("node_modules"), resolve(app, "node_modules"));
  console.log("Testing native preview", build);
}
const bridge = release ? undefined : startBridge(db, root + "/fhir");
const launch = () => Bun.spawn([process.execPath, "--no-env-file", release ? "scripts/engine-demo.ts" : "server.ts"], {
  cwd: release ? app : process.cwd(),
  stdout: wgm ? "pipe" : "inherit",
  stderr: "inherit",
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    // Keep the private administration and wiki recovery checks on the production bundle throughout
    // the forced disconnect and rejoin, even while developers edit sources.
    ...((contacts || sessionBrowser || mode.includes("--wiki")) ? { NODE_ENV: mode.includes("--dev") ? "development" : "production" } : {}),
    STOKE_DEMO: "1",
    STOKE_KEEP_DRAFT_HISTORY: "1",
    STOKE_ENGINE_REHEARSAL: dsn.href,
    STOKE_DEMO_BIND: "127.0.0.1",
    STOKE_BINARY_SWEEP: "off",
    PORT: String(port),
    PUBLIC_URL: root,
    ...(bridge ? { FHIR_UPSTREAM: bridge.engine.base } : {
      NODE_ENV: "production", STOKE_BUILD_ID: build!.slice(0, 16), STOKE_PUBLIC_PROJECTIONS: "1",
    }),
    SESSION_SECRET: pepper,
    ...(contacts ? testStewardEnvironment : {}),
    ...(communityIntake ? { STOKE_ENGINE_TRACKER_INTAKE: "1" } : {}),
    ...(mixed ? { STOKE_ENGINE_MIXED: "1" } : {}),
  },
});
let child = launch();
async function ready() {
  if (wgm) await waitForRehearsalProxy(child, bridge!.engine.base);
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
async function restartProxy() {
  child.kill("SIGKILL");
  await child.exited;
  child = launch();
  await ready();
}
try {
  await ready();
  if (ballots) {
    const {ballotAccessCheck} = await import("./engine-ballot-access");
    await ballotAccessCheck(root,!!mixed);
  }
  if (mode.includes("--admin")) {
    const run = Bun.spawn(["node","scripts/engine-space-admin.cjs",root,...mode], {
      stdout:"inherit", stderr:"inherit"
    });
    assert.equal(await run.exited,0);
  }
  if (mode.includes("--restart")) {
    const test = Bun.spawn(["node", "scripts/engine-restart.cjs", root], {
      stdout: "pipe", stdin: "pipe", stderr: "inherit",
    });
    try {
      const output = test.stdout.getReader();
      const line = await output.read();
      assert.equal(new TextDecoder().decode(line.value).trim(), "restart");
      await restartProxy();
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
  if (protectedTracker) {
    assert.equal((await fetch(root + "/fhir/Task/feedback")).status, 404);
  } else {
    const current = await get("Task/feedback");
    assert.equal(current.meta.versionId, "1");
  }
  let revoked;
  if (pageForm) {
    revoked = await pageFormJourney(root, !!mixed);
    if (pageFormBrowser) {
      const run = Bun.spawn(["node", "scripts/engine-page-form-browser.cjs", root, ...(mixed ? ["--mixed"] : [])], {
        stdout: "inherit", stderr: "inherit",
      });
      assert.equal(await run.exited, 0);
    }
  }
  if (sessionBrowser) {
    const session = Bun.spawn(["node", "scripts/engine-session-browser.cjs", root], { stdout:"inherit", stderr:"inherit" });
    assert.equal(await session.exited, 0);
  }
  if (pageFormBrowser || collectionBrowser) {
    const collections = Bun.spawn(["node", "scripts/engine-collection-browser.cjs", root], {
      stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await collections.exited, 0);
  }
  if (contacts) {
    const cookies = testStewardCookies(pepper);
    const run = Bun.spawn(["node", "scripts/engine-contacts.cjs", root], {
      stdout: "inherit", stdin: "pipe", stderr: "inherit",
    });
    run.stdin.write(JSON.stringify(cookies));
    await run.stdin.end();
    assert.equal(await run.exited, 0);
  } else if (communityJourney) {
    // The browser process has no database access. Remove an actual grant
    // only after both tabs have rendered their authorized results.
    const run = Bun.spawn(["node", "scripts/engine-browser.cjs", root, ...mode], {
      stdout: "pipe", stdin: "pipe", stderr: "inherit",
    });
    try {
      const message = await run.stdout.getReader().read();
      assert.equal(new TextDecoder().decode(message.value).trim(), "revoke");
      const { reviewReaders } = await import("./engine-routing");
      await transaction(db, { scope: "authority", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{
          request: { method: "PUT", url: "Group/review-readers", ifMatch: 'W/"1"' },
          resource: reviewReaders(["drew"]),
        }],
      });
      run.stdin.write("revoked\n");
      await run.stdin.end();
      assert.equal(await run.exited, 0);
    } finally {
      if (run.exitCode === null) run.kill();
    }
  } else if (routing || mode.includes("--browser") || mode.includes("--journeys")) {
    const run = Bun.spawn(
      ["node", "scripts/engine-browser.cjs", root, ...mode],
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
    if (!routing && !contacts) await mixed.check(root,db);
    await revoked?.();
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
    const committed: Array<() => Promise<void>> = [];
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
      const ack = await result.json();
      if (mode.includes("--restart")) await restartProxy();
      // Read before retry. A replay must never be necessary to publish an acknowledged write.
      const latest = await get("Task/feedback");
      assert.equal(latest.meta.versionId, expected.versions[0]);
      assert.equal(latest.status, expected.taskStatus);
      const retry = await submit();
      assert.equal(retry.status, 200);
      assert.equal(retry.headers.get("etag"), result.headers.get("etag"));
      assert.deepEqual(await retry.json(), ack);
      if (mode.includes("--restart")) {
        const version = expected.versions[0];
        const taskRef = "Task/feedback/_history/" + version;
        committed.push(async () => {
          const evidence = await get("Provenance?target=" + encodeURIComponent(taskRef));
          assert.equal(evidence.total, 1);
          const proof = evidence.entry[0].resource;
          assert.equal(proof.meta.versionId, expected.versions[2]);
          assert.equal(proof.agent[0].who.reference, expected.actor);
          if (step.device) assert.match(proof.agent[1].who.reference, /^Device\//);
          const source = proof.entity[0].what.reference;
          assert.match(source, /^QuestionnaireResponse\/[^/]+\/_history\/1$/);
          assert.deepEqual(proof.target.map((t: any) => t.reference), [taskRef, source]);
          const [task, response] = await Promise.all([get(taskRef), get(source)]);
          assert.deepEqual(task, latest);
          assert.equal(taskToIssue(task).status, expected.to);
          assert.equal(taskToIssue(task).resolution ?? null, expected.resolution);
          assert.equal(response.meta.versionId, expected.versions[1]);
          assert.equal(response.questionnaire, qr.questionnaire);
          assert.equal(response.subject.reference, "Task/feedback");
          assert.deepEqual(response.item, qr.item);
        });
        for (const verify of committed) await verify();
        assert.equal((await get("Task/feedback/_history")).total, committed.length + 1);
        assert.equal((await get("QuestionnaireResponse?subject=Task/feedback")).total, committed.length);
        console.log("Proxy restart, first read, exact retry and pinned evidence through", version);
      }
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
  await bridge?.backend.stop(true);
  await db.close();
  await rm(workspace,{recursive:true,force:true});
}
