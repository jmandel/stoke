import { expect, test } from "bun:test";
import { provisionWorkContacts } from "../../../scripts/engine-account-provision";
import { reviewScope } from "../../community/account";
import { JiraAccounts, jiraAccountSystem } from "../../port/jiraAccounts";
import { jiraEventActors } from "../../port/jiraEventActors";
import { sourceKey } from "../../port/reconciliation";
import { attributionResolver, reviewedJira } from "../../port/reviewedPeople";
import { fieldChangeRecords } from "../../workflow/source-field";
import { sourceMoveRecord } from "../../workflow/source-move";
import { policyResource } from "../access";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { identityBindings } from "./contact";
import { ScopedService } from "./index";

// Two reviewed Jira/Confluence pairs with the same display name. Keep the
// imported account keys off the public Practitioners, as in the actual port.
function importedPairs() {
  const name = "Morgan Lane";
  const rows = ["east", "west"].map(side => ({
    id: "cf-" + side, handle: "m-" + side, jira: "key-" + side, wiki: "wiki-" + side,
  }));
  const wiki = "confluence.hl7.org";
  const history = rows.flatMap(r =>
    [sourceKey(wiki, r.wiki), sourceKey(jiraAccountSystem, r.jira)].map(key => ({
      key, target: r.id, targetName: name, names: [name], handles: [r.handle],
    }))
  );
  const practitioners = rows.map(({ id }) => ({
    resourceType: "Practitioner", id, active: true, name: [{ text: name }],
  }));
  const accounts = new JiraAccounts();
  for (const r of rows) accounts.observe({ fields: { reporter: { key: r.jira, name: r.handle } } });
  const resolve = attributionResolver(history, practitioners);
  const jira = reviewedJira(resolve, "", accounts);
  const actors = jiraEventActors(resolve, accounts, "strict");
  const users = rows.map(r => ({ username: r.handle, name }));
  const who = (i: number) => ({ reference: "Practitioner/" + jira.id(users[i]) });
  const task = {
    resourceType: "Task", id: "jira-fhir-12", intent: "order", status: "completed",
    requester: who(0), owner: who(1),
  };
  const recorded = "2025-02-01T12:00:00Z";
  const page = {
    resourceType: "Composition", id: "cf-10", status: "final", date: recorded,
    type: { text: "Minutes" }, title: "Review",
    author: rows.map(r => ({ reference: "Practitioner/" + resolve(wiki, r.wiki, name, r.handle).id })),
  };
  const events = users.map((actor, i) => {
    const [change] = fieldChangeRecords("Task/" + task.id, {
      id: String(i + 8), items: [{ field: "Scheduling", toString: "Monday" }],
    }, recorded);
    actors.attribute("field", change, actor);
    return change;
  });
  const move = sourceMoveRecord({ target: "Task/" + task.id, history: "10", at: recorded, from: "Submitted", to: "Triaged" });
  actors.attribute("move", move, users[0]);
  return { task, page, events, move, practitioners };
}

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "merge and split cases persist separate, reversible corrections on named import pairs with independent permissions",
  async () => withRuntimeRoles(async (db, _reader, workflow) => {
    const { task, page, events, move, practitioners } = importedPairs();
    const ids = practitioners.map(p => p.id);
    const people = ids.map(id => "Practitioner/" + id);
    const staff = ["requester", "reviewer"];
    const config = JSON.stringify({ requester: 11, reviewer: 22, "cf-east": 33, "cf-west": 44 });
    const organization = { resourceType: "Organization", id: "example", name: "Example", active: true };
    await seed(db, [
      ...[...practitioners, page, task, ...events, move, organization,
        ...Array.from({ length: 5 }, (_, n) => ({
          resourceType: "PractitionerRole", id: "office-" + n, practitioner: { reference: people[0] },
        })),
        ...staff.map(id => ({ resourceType: "Practitioner", id, active: true })),
      ].map(resource => ({ scope: "public", resource })),
      { scope: ids[0], resource: { ...task, id: "hidden-task" } },
      ...ids.flatMap((id, i) => [
        { scope: id, resource: { resourceType: "Group", id, type: "person", actual: true } },
        { scope: "authority", resource: policyResource({
          id: "private-" + id, scope: id, root: "Group/" + id,
          managers: [people[i]], readers: [{ kind: "person" as const, reference: people[i] }],
        }) },
      ]),
    ]);
    await provisionWorkContacts(db, {
      identityReview: true, stewards: staff,
      employments: ids.map((id) => ({
        id: "work-" + id, person: id, organization: "example",
        start: "2024-01-01", email: id + "@example.org",
      })),
    }, config);
    const outside = () => db`select key,version,scope,body from revision where scope<>${reviewScope} order by key,version`;
    const baseline = await outside();
    const base = "http://localhost/fhir";
    const request = (path: string, parameter?: any[], key?: string, etag?: string) => new Request(base + "/" + path,
      parameter ? {
        method: "POST", body: JSON.stringify({ resourceType: "Parameters", parameter }),
        headers: { "content-type": "application/fhir+json", "idempotency-key": key!, ...(etag && { "if-match": etag }) },
      } : undefined);
    // Construct fresh services between requests, including lost-response retries.
    const service = (ordinary = false) => new ScopedService(ordinary ? workflow : db, base, "test",
      undefined, undefined, true, identityBindings(config));
    const signed = (req: Request, i = 1) => service().handle(req, "Practitioner/" + staff[i], "github", i ? 22 : 11);
    const success = async (pending: Response | Promise<Response>) => {
      const response = await pending;
      const data = await response.json();
      expect(response.status, JSON.stringify(data)).toBe(200);
      return data;
    };
    const stable = async () => {
      expect(await outside()).toEqual(baseline);
      const ordinary = service(true);
      const read = (path: string) => success(ordinary.handle(request(path), people[0]));
      expect((await read("Composition/" + page.id)).author).toEqual(page.author);
      expect(await read("Task/" + task.id)).toMatchObject({ requester: task.requester, owner: task.owner });
      for (const [i, person] of people.entries()) {
        for (const [n, id] of ids.entries()) {
          expect((await ordinary.handle(request("Group/" + id), person)).status).toBe(i === n ? 200 : 404);
        }
        expect((await read("Provenance/" + events[i].id)).agent[0].who.reference).toBe(person);
        const contacts = await success(signed(request(person + "/$work-contacts")));
        expect(contacts.entry.map((r: any) => r.resource.id)).toEqual(["work-" + ids[i]]);
      }
    };
    await stable();
    const form = await success(signed(request("Task/$identity-review-form"), 0));
    const ref = (linkId: string, key: string) => ({
      linkId, answer: [{ valueReference: { reference: key + "/_history/1" } }],
    });
    const open = async (i: number, evidence: { id: string } = events[i]) => {
      const action = i ? "merge-people" : "split-people";
      const coding = form.item.find((item: any) => item.linkId === "action")
        .answerOption.find((option: any) => option.valueCoding.code === action);
      const response = await success(signed(request("Task/$request-identity-review", [{
        name: "questionnaireResponse",
        resource: {
          resourceType: "QuestionnaireResponse", status: "completed", questionnaire: form.url + "|" + form.version,
          item: [
            { linkId: "action", answer: [coding] },
            ref(i ? "retire" : "source", people[i]),
            ref(i ? "retain" : "destination", people[1 - i]),
            ref("evidence", "Provenance/" + evidence.id),
            { linkId: "reason", answer: [{ valueString: "Review a disputed field change" }] },
          ],
        },
      }], "file-" + i + "-" + evidence.id), 0));
      return "Task/" + response.id;
    };
    // A real status move by the right person and a field event by their
    // namesake may be review evidence. Neither can be applied to this actor.
    for (const evidence of [move, events[1]]) {
      const unsupported = await open(0, evidence);
      expect((await signed(request(unsupported + "/$attribution-plan"))).status).toBe(409);
    }
    const cases = [await open(0), await open(1)];
    // Versioned public and contact references identify work to inspect.
    // No sign-in identifier, contact detail, private work or grant appears.
    const compare = async (i: number) => {
      const comparison = await success(signed(request(cases[i] + "/$identity-impact")));
      validateResource(comparison);
      const warnings = comparison.parameter.filter((p: any) => p.name === "review").map((p: any) => p.valueString);
      expect(warnings.some((msg: string) => msg.startsWith("Read policies differ."))).toBeTrue();
      expect(warnings.some((msg: string) => msg.startsWith("Both accounts"))).toBeTrue();
      expect(JSON.stringify(comparison)).not.toMatch(/@example|private-|Group\/|hidden-|:33[,}]|:44[,}]/);
      const accounts = comparison.parameter.filter((p: any) => p.name === "account");
      expect(accounts).toHaveLength(2);
      for (const [n, entry] of accounts.entries()) {
        const named = (name: string) => entry.part.find((p: any) => p.name === name);
        expect(named("side").valueCode).toBe((i ? ["retain","retire"] : ["source","destination"])[n]);
        expect(named("person").valueReference.reference).toBe(people[n] + "/_history/1");
        expect(named("configuredBinding").valueBoolean).toBeTrue();
        const counts: Record<string, number> = {}, examples: Record<string, string[]> = {};
        for (const section of entry.part.filter((p: any) => p.name === "links")) {
          const [relation, count, ...refs] = section.part;
          counts[relation.valueCode] = count.valueInteger;
          examples[relation.valueCode] = refs.map((r: any) => r.valueReference.reference);
        }
        expect(counts).toMatchObject({
          "work-contacts": 1, "Provenance.agent": n ? 1 : 2, "Composition.author": 1,
          "Task.requester": n ? 0 : 1, "Task.owner": n ? 1 : 0,
          "PractitionerRole.practitioner": n ? 0 : 5,
        });
        expect(examples["work-contacts"]).toEqual(["PractitionerRole/work-" + ids[n] + "/_history/1"]);
        expect(examples["PractitionerRole.practitioner"]).toHaveLength(n ? 0 : 3);
      }
      return warnings;
    };
    for (const i of [0, 1]) await compare(i);
    const change = async (i: number, decision: "apply" | "reverse") => {
      const plan = await signed(request(cases[i] + "/$attribution-plan"));
      const { parameter } = await success(plan);
      const field = (name: string) => parameter.find((p: any) => p.name === name);
      const original = people[i] + "/_history/1", other = people[1 - i] + "/_history/1";
      expect(field("event").valueReference.reference).toBe("Provenance/" + events[i].id + "/_history/1");
      expect(field("original").valueReference.reference).toBe(original);
      expect(field("effective").valueReference.reference).toBe(decision === "apply" ? original : other);
      expect(field("proposed").valueReference.reference).toBe(decision === "apply" ? other : original);
      expect(field("decision").valueCode).toBe(decision);
      const confirm = () => signed(request(cases[i] + "/$confirm-attribution", [
        field("decision"), field("digest"), field("expires"),
        { name: "reason", valueString: "Checked independent source evidence" },
      ], decision + "-" + i, plan.headers.get("etag")!));
      const result = await success(confirm());
      expect(await success(confirm())).toEqual(result);
      expect(result.output?.[0].valueReference.reference).toBe(decision === "apply" ? other : undefined);
      const review = await success(signed(request(cases[i] + "/$identity-review")));
      expect(review.entry[0].resource).toEqual(result);
      expect((await service(true).handle(request(cases[i]), people[i])).status).toBe(404);
      expect((await service().handle(request(cases[i] + "/$identity-review"), people[i], "github", i ? 44 : 33)).status).toBe(403);
      await stable();
    };
    await change(0, "apply");
    expect((await compare(0)).some((msg: string) => msg.includes("private correction"))).toBeTrue();
    await change(1, "apply");
    await change(0, "reverse");
    await change(1, "reverse");
    const updates = await db`select key,version,body from revision where scope=${reviewScope}
      and key like 'Basic/attr-%' order by key,version`;
    expect(updates).toHaveLength(4);
    for (const [i, event] of events.entries()) {
      const rows = updates.map((r: any) => JSON.parse(r.body)).filter((r: any) =>
        r.subject.reference === "Provenance/" + event.id + "/_history/1");
      expect(rows.map((r: any) => r.code.coding[0].code)).toEqual(["apply", "reverse"]);
      expect(rows.map((r: any) => r.extension.find((x: any) => x.url.endsWith("-effective")).valueReference.reference))
        .toEqual([people[1 - i], people[i]].map(p => p + "/_history/1"));
    }
    expect(await workflow`select key from revision where scope=${reviewScope}`).toHaveLength(0);
  }),
  20000,
);
