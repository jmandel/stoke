import { describe, expect, test } from "bun:test";
import { provisionWorkContacts } from "../../../scripts/engine-account-provision";
import { contactScope, stewardRoster } from "../../community/account";
import { searchFixture } from "../search/search-fixture";
import { seed } from "../store";
import { identityBindings } from "./contact";
import { ScopedService } from "./index";

describe.skipIf(!process.env.ENGINE_TEST_DB)("initial contact installation", () => {
  const fixture = searchFixture();
  test("explicit subjects and bindings required, existing contacts never replaced", async () => {
    const db = fixture.db;
    await seed(db, ["gh-operator", "rivera", "gh-inactive"].map(id => ({
      scope: "public", resource: { resourceType: "Practitioner", id, active: id !== "gh-inactive" },
    })));
    await seed(db, [{ scope: "public", resource: {
      resourceType: "Organization", id: "org", name: "Employer",
    } }]);
    const bindings = '{"gh-operator":321,"gh-inactive":123}';
    const employments = [{ id: "rivera-job", person: "rivera", organization: "org",
      start: "2020-01-01", email: "previous@example.invalid" }];
    const plan = { stewards: ["gh-operator"], employments: [
      ...employments, { id: "second", person: "rivera", organization: "org", active: false, start: "2020-01-01" },
    ] };
    for (const bad of [
      { ...plan, stewards: ["gh-inactive"] },
      { ...plan, stewards: ["rivera"] },
      { ...plan, employments: [...employments, ...employments] },
      ...[{ person: "missing" }, { organization: "missing" }, { start: "2022-02-30" },
        { end: "2019-01-01" }, { email: undefined }].map(change => ({
          ...plan, employments: [...employments, { ...employments[0], id: "another", ...change }],
        })),
    ]) await expect(provisionWorkContacts(db, bad, bindings)).rejects.toThrow();
    expect(await db`select key from resource where scope <> 'public'`).toHaveLength(0);
    await provisionWorkContacts(db, plan, bindings);
    const service = new ScopedService(db, "http://localhost/fhir", "test", undefined, undefined, true,
      identityBindings(bindings));
    const response = await service.handle(new Request("http://localhost/fhir/Practitioner/rivera/$work-contacts"),
      "Practitioner/gh-operator", "github", 321);
    expect(response.status).toBe(200);
    const { entry } = await response.json();
    expect(entry[0].resource.telecom[0].value).toBe(employments[0].email);
    expect(entry[1].resource.active).toBe(false);
    expect(entry[1].resource).not.toHaveProperty("telecom");
    await expect(provisionWorkContacts(db, plan, bindings)).rejects.toMatchObject({ errno: "23505" });
    expect(await db`select key from revision where scope=${contactScope}`).toHaveLength(2);
    expect(await db`select key from revision where key=${stewardRoster}`).toHaveLength(1);
  });
});
