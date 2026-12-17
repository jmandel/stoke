import { excerptUrl } from "../src/searchExcerpt";
import { prepareVote } from "./engine-agent";
import { spaceToGroup } from "../src/model";
import { pageComposition } from "../src/wiki/model";
import { strict as assert } from "node:assert";
import type { SQL } from "bun";
import { authorityScope, policyResource } from "../src/engine/access";
import { transaction } from "../src/engine/commit";
import { workbenchSeed } from "./engine-workbench";

export function mixedFixture(seed: any[], ballotVoter=false) {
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
    readers: [{ kind: "group", reference: "Group/committee" },
      ...(ballotVoter ? [{kind:"person" as const,reference:"Practitioner/sim-ballot-a"}] : [])],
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
      { resource: {resourceType: "Organization", id: "panel-org", name: "Panel office"}, scope: "panel" },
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
      assert.deepEqual(mine.tokens.filter((t:any) => t.state === "active").map((t:any) => t.id), [grant.id]);
      assert(!JSON.stringify(mine).includes("secretHash"));
      assert.equal(
        ((await (await fetch(tokens, { headers: sam })).json()) as any).tokens
          .length,
        0
      );
      const base = root + "/fhir/";
      const get = (path: string, headers: Record<string, string> = {}) =>
        fetch(base + path, { headers });
      // Exercise a type outside the application's usual set. Its advertised
      // search surface must use the same reader for every transport.
      const panelOrg = async (headers: Record<string, string>, visible: boolean) => {
        const key = "Organization/panel-org";
        const search = "Organization?_id=panel-org&_summary=count";
        const expected = visible ? 200 : 404;
        assert.equal((await get(key, headers)).status, expected);
        assert.equal((await get(key + "/_history/1", headers)).status, expected);
        const count = async (res: Response) => {
          assert.equal(res.status, 200);
          assert.match(res.headers.get("cache-control") ?? "", /no-store/);
          assert.equal(((await res.json()) as any).total, Number(visible));
        };
        await count(await get(search, headers));
        await count(await fetch(base + "Organization/_search?_id=panel-org", {
          method: "POST", headers: {...headers, "content-type": "Application/X-WWW-Form-Urlencoded ; charset=UTF-8"},
          body: "_summary=count",
        }));
        const batch = await fetch(base, {
          method: "POST", headers: {...headers, "content-type": "application/fhir+json"},
          body: JSON.stringify({resourceType:"Bundle", type:"batch",
            entry: [key, search].map(url => ({request: {method:"GET", url}}))}),
        });
        assert.equal(batch.status, 200);
        const {entry} = await batch.json() as any;
        assert.equal(parseInt(entry[0].response.status), expected);
        assert.equal(entry[1].resource.total, Number(visible));
      };
      await panelOrg(drew, true);
      await panelOrg(sam, false);
      await panelOrg({}, false);
      await panelOrg(agent, false);
      // Exercise the real proxy, including the form-to-GET conversion, with
      // a private tracker and a separate private space. The delegated issue
      // has a narrower audience than its owner's browser, even if both
      // credentials arrive on the same request.
      const system = root + "/fhir";
      const compartment = system + "/Practitioner/drew/";
      const postSearch = (url: string, headers: Record<string, string>, params: Record<string, string>) =>
        fetch(url, { method: "POST", headers, body: new URLSearchParams(params) });
      const checkSearch = async (headers: Record<string, string>, tracker: "full" | "one" | "none", panel: boolean) => {
        const ids = [
          "feedback", "work-cda-1", "work-cda-2", "tracker-cda", "panel", "panel-org", "panel-agenda",
          "agenda-file", "committee", "restricted-policy", "panel-policy", grant.id,
        ].join(",");
        const compare = async (url: string, filter: string, expected: string[]) => {
          const suffix = filter ? "?" + filter : "";
          for (const response of [
            await fetch(url + suffix + (suffix ? "&" : "?") + "_id=" + ids, { headers }),
            await postSearch(url + "/_search" + suffix, headers, { _id: ids }),
          ]) {
            assert.equal(response.status, 200, url);
            assert.match(response.headers.get("cache-control") ?? "", /no-store/);
            const result = await response.json() as any;
            assert.equal(result.total, expected.length, url);
            const rows = result.entry ?? [];
            assert.deepEqual(rows.map((e: any) => e.resource.id).sort(), [...expected].sort(), url);
            const file = rows.find((e: any) => e.resource.id === "agenda-file")?.resource;
            if (file) assert.equal(Buffer.from(file.data, "base64").toString(), "Private appendix");
          }
        };
        const tasks = tracker === "full" ? ["work-cda-1", "work-cda-2"] : tracker === "one" ? ["work-cda-1"] : [];
        await compare(system, "_type=Task,Basic,Organization,Group,Composition,Binary", [
          "feedback", ...tasks, ...(tracker === "full" ? ["tracker-cda"] : []),
          ...(panel ? ["panel", "panel-org", "panel-agenda", "agenda-file"] : []),
        ]);
        await compare(compartment + "Group", "", panel ? ["panel"] : []);
        await compare(compartment + "*", "_type=Group,Composition", panel ? ["panel", "panel-agenda"] : []);
      };
      await checkSearch({}, "none", false);
      await checkSearch(sam, "none", false);
      await checkSearch(drew, "full", true);
      await checkSearch({ "x-stoke-acting-as": "guest" }, "none", true);
      await checkSearch(agent, "one", false);
      await checkSearch({ ...drew, ...agent }, "one", false);
      for (const route of [system, compartment + "*"]) {
        assert.equal((await postSearch(route + "/_search", { ...drew, authorization: "" }, {})).status, 401);
        assert.equal((await postSearch(route + "/_search", { ...sam, "x-stoke-time": "2026-01-01T00:00:00Z" }, {})).status, 403);
        const claim = await postSearch(route + "/_search", { ...sam, prefer: "handling=lenient" }, {
          _id: "panel", _type: "Group", "x-stoke-acting-as": "drew",
        });
        assert.equal(claim.status, 200);
        assert.equal((await claim.json() as any).total, 0);
        const intersection = await postSearch(route + "/_search?_type=Group", drew, { _type: "Composition" });
        assert.equal(intersection.status, 200);
        assert.equal((await intersection.json() as any).total, 0);
        const page = await (await postSearch(route + "/_search", drew, { _count: "1" })).json() as any;
        const next = new URL(page.link.find((l: any) => l.relation === "next").url);
        assert.equal(next.origin + next.pathname, route);
        assert.equal((await fetch(next, { headers: drew })).status, 200);
        assert.equal((await fetch(next, { headers: agent })).status, 410);
        assert.equal((await postSearch(route + "/_search", sam, { _cursor: next.searchParams.get("_cursor")! })).status, 410);
      }
      const postOrg = (headers: Record<string, string>) => fetch(base + "Organization/_search", {
        method: "POST", headers: {...drew, ...headers}, body: new URLSearchParams({_id: "panel-org"}),
      });
      assert.equal((await postOrg({"content-type": "application/x-www-form-urlencoded-other"})).status, 415);
      assert.equal((await postOrg({authorization: ""})).status, 401);
      const xml = {...drew, accept: "application/fhir+xml"};
      assert.equal((await get("metadata", xml)).status, 406);
      assert.equal((await get("Task", {...drew, accept: "application/fhir+json;q=0, */*"})).status, 406);
      const first = await fetch(base + "Task/_search", {
        method: "POST", headers: xml, body: new URLSearchParams({_count: "1", _format: "json"}),
      });
      assert.equal(first.status, 200);
      const page = await first.json() as any;
      const continuation = new URL(page.link.find((l: any) => l.relation === "next").url);
      assert.equal(continuation.origin, root);
      assert.equal(continuation.searchParams.get("_format"), "json");
      const second = await fetch(continuation, {headers: xml});
      assert.equal(second.status, 200);
      assert.notEqual((await second.json() as any).entry[0].fullUrl, page.entry[0].fullUrl);
      // The FHIR base here differs from the bridge URL. Only the advertised
      // local base and relative form designate the same record.
      const org = "Organization/panel-org";
      const external = "https://other.example/fhir/" + org;
      const refs = [org, base + org, external, base + org + "/other", base + "nested/panel-org"];
      await transaction(db, {scope: "panel", actor: "fixture"}, {
        resourceType: "Bundle", type: "transaction",
        entry: refs.map((reference, i) => ({
          request: {method: "PUT", url: "Basic/panel-" + i, ifNoneMatch: "*"},
          resource: {resourceType: "Basic", id: "panel-" + i, code: {text: "Panel"}, author: {reference}},
        })),
      });
      const checkRefs = async (headers: Record<string, string>, visible: boolean) => {
        const check = async (path: string, ids: string[]) => {
          const res = await get(path, headers);
          assert.equal(res.status, 200, path + " " + await res.clone().text());
          const results = (await res.json() as any).entry ?? [];
          assert.deepEqual(results.map((e: any) => e.resource.id).sort(), visible ? ids : [], path);
        };
        const both = ["panel-0", "panel-1"];
        const all = [...both, "panel-org"];
        for (const ref of [org, base + org, "panel-org", external])
          await check("Basic?author=" + encodeURIComponent(ref), ref === external ? ["panel-2"] : both);
        await check("Basic?author:Organization._id=panel-org&_include=Basic:author", all);
        await check("Organization?_has:Basic:author:_id=panel-1&_revinclude=Basic:author", all);
        await check("Basic?_filter=" + encodeURIComponent("author re " + org), both);
      };
      await checkRefs(drew, true);
      await checkRefs(sam, false);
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
      const tag = rows.headers.get("etag");
      assert(tag);
      const recheck = { ...drew, "if-none-match": tag };
      const current = await get(outline, recheck);
      assert.equal(current.status, 304);
      assert.equal(current.headers.get("etag"), tag);
      assert.match(current.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(await current.text(), "");
      assert.equal((await get(outline, {...sam, "if-none-match": tag})).status, 404);
      assert.equal((await get(outline, {...drew, "if-none-match": 'W/"old"'})).status, 200);
      const matches = "Composition?_text=diagram&_count=10&_maxresults=10&_total=none&_elements=title";
      const excerptSearch = matches + "&_stoke-excerpt=true";
      const projected = await (await get(excerptSearch, drew)).json() as any;
      const agenda = projected.entry.find((e:any) => e.resource.id === "panel-agenda");
      assert.equal(agenda.resource.text, undefined);
      assert.match(agenda.search.extension.find((x:any) => x.url === excerptUrl).valueString, /diagram/i);
      const plain = await (await get(matches, drew)).json() as any;
      assert(!JSON.stringify(plain).includes(excerptUrl));
      assert.equal((await get(matches + "&_stoke-excerpt=false", drew)).status, 400);
      const pagedExcerpts = excerptSearch.replace("&_maxresults=10", "");
      const paged = await (await get(pagedExcerpts, drew)).json() as any;
      assert.deepEqual(paged.entry, projected.entry);
      assert.equal((await get(pagedExcerpts.replace("&_elements=title", ""), drew)).status, 400);
      for (const query of [excerptSearch, pagedExcerpts]) {
        for (const headers of [sam, {}]) {
          const hidden = await get(query, headers);
          assert.equal(hidden.status, 200);
          assert(!(await hidden.text()).includes("panel-agenda"));
        }
      }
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
      await transaction(db, { scope: "panel", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction", entry: [{
          request: {method:"PUT", url:"Composition/panel-agenda", ifMatch:'W/"1"'},
          resource: {...pages[1], title:"Revised panel agenda"},
        }],
      });
      const changed = await get(outline, recheck);
      assert.equal(changed.status, 200);
      assert.notEqual(changed.headers.get("etag"), tag);
      assert.deepEqual(((await changed.json()) as any[]).map(r=>r.title), ["Revised panel agenda"]);
      recheck["if-none-match"] = changed.headers.get("etag")!;
      assert.equal((await get(outline, recheck)).status, 304);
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
      assert.equal((await fetch(base + "Task/_search", {
        method: "POST",
        headers: { ...drew, "x-stoke-time": "2025-02-03T00:00:00Z" },
        body: new URLSearchParams({ _summary: "count" }),
      })).status, 403);
      const populate = task + "/$populate?transition=resolve-change";
      assert.equal((await get(populate, sam)).status, 404);
      const form = await get(populate, drew);
      assert.equal(form.status, 200);
      const discover = async (as?: Record<string, string>) =>
        (await get("metadata", as)).json();
      assert.deepEqual(await discover(), await discover(agent));
      // The conflict test commits two transitions and the live refresh
      // journey posts three comments, each with its own idempotency key.
      const priorReceipts = (process.argv.includes("--browser") ? 2 : 0)
        + (process.argv.includes("--journeys") ? 3 : 0);
      assert.equal((await db`select 1 from receipt`).length, priorReceipts);
      if (process.argv.includes("--browser")) {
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
        await panelOrg(drew, false);
        await checkSearch(drew, "none", false);
        await checkSearch({ ...drew, ...agent }, "none", false);
        await checkRefs(drew, false);
        assert.equal((await get(outline, drew)).status, 404);
        assert.equal((await get(outline, recheck)).status, 404);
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
        for (const route of [system, compartment + "Group", compartment + "*"])
          assert.equal((await postSearch(route + "/_search", { ...drew, ...agent }, {})).status, 401);
        console.log("System and Practitioner compartment GET and form POST scopes verified before and after revocation");

        assert.equal((await fetch(cursor, { headers: drew })).status, 410);
        await milestone("revoked");
        if (watcher) assert.equal(await watcher.exited, 0);
      } finally {
        if (watcher?.exitCode === null) watcher.kill();
      }
      // The host must forget a previously selected account even on routes
      // that do not enter the scoped FHIR reader.
      const steward = { "x-stoke-acting-as": "steward" };
      assert.equal((await fetch(tokens, { headers: steward })).status, 200);
      await transaction(db, { scope: "public", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{
          request: { method: "PUT", url: "Practitioner/steward" },
          resource: { resourceType: "Practitioner", id: "steward", active: false },
        }],
      });
      assert.equal((await get("Task/$populate?tracker=CDA", steward)).status, 401);
      assert.equal((await get("Task", steward)).status, 401);
      console.log(
        "Scoped reads, posted search, issue delegation and membership revocation verified"
      );
    },
  };
}
