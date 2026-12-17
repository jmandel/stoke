import { upgradeCatalog } from "../generations";
import { preCommunityGeneration } from "../metadata";
import { beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { seed, type Access } from "../store";
import { searchFixture } from "./search-fixture";

describe.skipIf(!process.env.ENGINE_TEST_DB)("indexed canonical terminology", () => {
  const reader = searchFixture();
  const visible: Access = { actor: "public-reader", epoch: "1", scopes: ["public"] };
  const both: Access = { actor: "both-reader", epoch: "1", scopes: ["public", "private"] };
  const system = "https://example.org/codes";
  const url = "https://example.org/sets/Case";
  const lower = url.toLowerCase();
  const mutable = "https://example.org/sets/mutable";
  const set = (id: string, url: string, version: string, code: string) => ({
    resourceType: "ValueSet", id, url, version, status: "active",
    compose: { include: [{ system, concept: [{ code }] }] },
  });
  const query = (value: string, key = "code:in") => new URLSearchParams({ [key]: value }).toString();
  const ids = (ref: string, access = visible) => reader.matchIds(access, "Task", query(ref));
  async function unavailable(ref: string, access = visible) {
    const { status, body } = await reader.req(access, "GET", "Task", query(ref, "code:not-in"));
    expect(status, ref).toBe(422);
    expect(body.resourceType).toBe("OperationOutcome");
    return body.issue[0].diagnostics;
  }

  beforeAll(async () => {
    const resources = [
      ...["a", "b", "c"].map(code => ({
        resourceType: "Task", id: code, status: "requested", intent: "order",
        code: { coding: [{ system, code }] },
      })),
      set("upper-v1", url, "v1", "a"),
      set("upper-v2", url, "v2", "b"),
      set("lower-v1", lower, "v1", "c"),
      set("changing", mutable, "v1", "a"),
      // The same URL on another kind cannot make either lookup ambiguous.
      set("shared", system, "v1", "b"),
      {
        resourceType: "CodeSystem", id: "codes", url: system, status: "active",
        content: "complete", hierarchyMeaning: "is-a",
        concept: [{ code: "root", concept: [{ code: "a" }] }],
      },
    ];
    await seed(reader.db, [
      ...resources.map(resource => ({ resource, scope: "public" })),
      { resource: set("hidden", lower, "v1", "b"), scope: "private" },
    ]);
    // Generation 14 did not extract terminology URLs. A clean upgrade
    // must populate the hidden candidate term before any searches run.
    await reader.db`delete from indexed_term where code='@canonical'`;
    await reader.db`update index_build set definition=${preCommunityGeneration}`;
    expect(await upgradeCatalog(reader.db)).not.toBeNull();
    const [prior] = await reader.db`select count(*)::int as n from indexed_term
      where slot=(select previous from index_state) and code='@canonical'`;
    expect(prior.n).toBe(0);
  });

  test("checks exact URL, resource kind, visible versions and duplicate visible heads", async () => {
    // Distinct URLs share the same candidate digest.
    const [row] = await reader.db`
      select count(distinct folded_digest)::int as digests, count(distinct value)::int as urls
      from term where code='@canonical' and key in ('ValueSet/upper-v1','ValueSet/lower-v1')`;
    expect([row.digests, row.urls]).toEqual([1, 2]);
    expect(await ids(url + "|v1")).toEqual(["a"]);
    expect(await ids(url + "|v2")).toEqual(["b"]);
    expect(await ids(lower)).toEqual(["c"]);
    expect(await ids(lower + "|v1")).toEqual(["c"]);
    expect(await ids(system)).toEqual(["b"]);
    expect(await reader.matchIds(visible, "Task", query(system + "|root", "code:below"))).toEqual(["a"]);

    const missing = await unavailable(url + "|unknown");
    expect(await unavailable(url)).toBe(missing);
    expect(await unavailable(url.replace("Case", "CASE"))).toBe(missing);
    expect(await unavailable(lower, both)).toBe(missing);
    expect(await unavailable(lower + "|v1", both)).toBe(missing);
  });

  test("updates the active URL and removes it on delete despite retained revisions", async () => {
    const key = "ValueSet/changing";
    const next = mutable + "-next";
    const active = async () => {
      const rows = await reader.db`select value from term where key=${key} and code='@canonical'`;
      return rows.map((r: { value: string }) => r.value);
    };
    const write = (entry: object) => transaction(reader.db, { actor: "writer", scope: "public" }, {
      resourceType: "Bundle", type: "transaction", entry: [entry],
    });
    expect(await ids(mutable)).toEqual(["a"]);
    expect(await active()).toEqual([mutable]);
    await write({
      request: { method: "PUT", url: key, ifMatch: 'W/"1"' },
      resource: set("changing", next, "v2", "b"),
    });
    expect(await active()).toEqual([next]);
    await unavailable(mutable);
    await unavailable(next + "|v1");
    expect(await ids(next + "|v2")).toEqual(["b"]);
    await write({ request: { method: "DELETE", url: key, ifMatch: 'W/"2"' } });
    expect(await active()).toEqual([]);
    await unavailable(next);
    await unavailable(mutable);
    await unavailable(key);
  });
});
