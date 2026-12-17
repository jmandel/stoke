import { beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { seed, type Access } from "../store";
import { idsOf, searchFixture } from "./search-fixture";

describe.skipIf(!process.env.ENGINE_TEST_DB)("R4-403 string normalization", () => {
  const fixture = searchFixture();
  const publicOnly = { actor: "reader", epoch: "1", scopes: ["public"] };
  const grant = { ...publicOnly, scopes: ["public", "staff"], only: ["Task/private", "Composition/private"] };
  const label = "O’Bríen\t  FHIR-I  4.0.1";
  const plain = "OBrien FHIR-I 4.0.1";
  const task = (id: string, description: string) => ({
    resourceType: "Task", id, description, status: "requested", intent: "order",
    lastModified: "2026-04-01T12:00:00Z", owner: { reference: "Practitioner/" + id },
  });
  const page = (id: string, title: string) => ({
    resourceType: "Composition", id, title, status: "final", type: { text: "minutes" },
    date: "2026-04-01T12:00:00Z", author: [{ display: "Clerk" }],
  });
  const read = async (kind: string, params: Record<string, string>, access: Access = publicOnly) =>
    idsOf(await fixture.engine.search(access, kind + "?" + new URLSearchParams({ _sort: "_id", ...params })));
  beforeAll(async () => {
    const rows = [
      ["curly", "O’Bríen", label],
      ["plain", "OBrien", plain],
      ["straight", "O'Brien", "O'Brien\u00a0FHIR-I   4.0.1"],
      ["private", "OBrien", plain],
      ["other", "OBrien", plain],
      ["version", "O'Brien", "O'Brien FHIRI 401"],
    ];
    await seed(fixture.db, rows.flatMap(([id, family, title]) =>
      [task(id, title), page(id, title), {resourceType: "Practitioner", id, name: [{family}]}]
        .map(resource => ({scope: ["private", "other"].includes(id) ? "staff" : "public", resource}))));
  });

  test("normalization is idempotent and does not turn nonempty text into a wildcard", async () => {
    for (const value of ["'", "’", "\u0301", "\t  ", "FHIR-I", "O’Bríen", "A\u202fB", "4.0.1", "100%_x"]) {
      const [row] = await fixture.db`select public.fold_string(${value}) as once,
        public.fold_string(public.fold_string(${value})) as twice`;
      expect(row.once).not.toBe("");
      expect(row.once).toBe(row.twice);
    }
  });

  test("family search through a typed edge preserves separate target grants and exact values", async () => {
    const visible = ["curly", "plain", "straight", "version"];
    for (const word of ["O’Brien", "O'Brien", "OBRIEN", "oʼbrien", "  obrie", "O＇Brie"]) {
      expect(await read("Practitioner", {family: word})).toEqual(visible);
      expect(await read("Task", {"owner:Practitioner.family": word}, grant)).toEqual(visible);
    }
    expect(await read("Practitioner", {"family:exact": "O’Bríen"})).toEqual(["curly"]);
    expect(await read("Practitioner", {"family:exact": "OBrien"})).toEqual(["plain"]);
    expect(await read("Task", {"owner:Practitioner.family": "obrien"},
      {...grant, only: [...grant.only, "Practitioner/private"]})).toEqual([...visible,"private"].sort());
  });

  for (const [kind, field, sort] of [["Task", "summary", "-modified,_id"], ["Composition", "title", "-date,_id"]]) {
    test(kind + " terms, ordered listings, trigram lookup and Boolean matching agree", async () => {
      const modes: Record<string,string>[] = [{ _sort: "_id" }, { _sort: sort, _count: "10", _maxresults: "10", _total: "none" }];
      for (const mode of modes) {
        const hits = (params: Record<string,string>, access?: Access) => read(kind, {...params, ...mode}, access);
        const visible = ["curly", "plain", "straight"];
        expect(await hits({[field]: "o'brien   fhir-i"})).toEqual(visible);
        expect(await hits({[field + ":contains"]: "BRIEN\t FHIR-I"})).toEqual(visible);
        expect(await hits({[field + ":contains"]: "BRIEN\t FHIR-I"}, grant)).toEqual(["curly","plain","private","straight"]);
        expect(await hits({_filter: field + ' eq "' + plain + '"'})).toEqual(visible);
        expect(await hits({_filter: field + ' co "Brien  FHIR-I"'})).toEqual(visible);
        expect(await hits({[field + ":exact"]: label})).toEqual(["curly"]);
        expect(await hits({[field + ":exact"]: plain})).toEqual(["plain"]);
        expect(await hits({[field + ":contains"]: "FHIRI 401"})).toEqual(["version"]);
        expect(await hits({[field + ":contains"]: "FHIR-I 401"})).toEqual([]);
        for (const needle of ["'", "\u0301", "\t\t", "   "])
          expect(await hits({[field + ":contains"]: needle})).toEqual([]);
      }
    });
  }

  test("new revisions replace old normalized title and summary postings together", async () => {
    await transaction(fixture.db, {actor: "writer", scope: "public"}, {
      resourceType: "Bundle", type: "transaction",
      entry: [task("plain", "D’Ange\t  notes"), page("plain", "D’Ange\t  notes")].map(resource => ({
        request: {method: "PUT", url: resource.resourceType + "/plain"}, resource,
      })),
    });
    for (const [kind, field] of [["Task","summary"], ["Composition","title"]]) {
      expect(await read(kind, {[field + ":contains"]: "dange notes"})).toEqual(["plain"]);
      expect(await read(kind, {[field + ":contains"]: plain})).toEqual(["curly","straight"]);
    }
  });
});
