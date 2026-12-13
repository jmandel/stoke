import { expect, test } from "bun:test";
import { joinTracker } from "../model";
import { compileQuery, issueSearchPath } from "../query";
import { PSS } from "../workflow/hl7";
import { childParam, matchingParents } from "../childSearch";
import { orSearch } from "../orSearch";
import { translateJql } from "./jql";
import { embedsOf } from "../blocks/model";
import { convertStorage } from "./confluence";
import { depsOf } from "../readCache";

const tracker = joinTracker(
  {
    id: "tr-pss",
    key: "PSS",
    name: "Project Scope Statement",
    counter: 0,
    workflow: PSS.workflow.id,
    fieldSet: PSS.fieldSet.id,
  },
  PSS.workflow,
  PSS.fieldSet
);
const ctx = {
  trackers: [tracker],
  userByName: () => undefined,
  spaceIdByKey: () => undefined,
  issueIdByKey: () => undefined,
  me: "",
};
const parent = 'project = PSS AND issuetype = "Project Scope Statement"';
const query =
  parent +
  ' AND issueFunction in parentsOf("text ~ External AND resolution = Unresolved") AND status = Consensus-Review';
const table = (jql: string) =>
  convertStorage(
    `<ac:structured-macro ac:name="jira"><ac:parameter ac:name="jqlQuery">${jql}</ac:parameter></ac:structured-macro>`,
    {
      jql: (q) => {
        const r = translateJql(q, ctx);
        return "error" in r ? r : { ...r, show: ["key", "status"] };
      },
    }
  );

test("PSS migration produces a live table with an explicit full text fidelity note", () => {
  const out = table(query);
  expect(out.notes).toContainEqual(
    expect.objectContaining({
      what: "macro:jira-query",
      grade: "approximate",
      detail: expect.stringContaining("comments"),
    })
  );
  const [e] = embedsOf(out.markdown);
  expect(e.query).toContain('hasChild = "text ~ External AND resolution IS EMPTY"');
  const c = compileQuery(e.query, ctx);
  expect(issueSearchPath(c)).toStartWith("Task/$or?");
  // Changing a child must invalidate the result even if the child does not
  // match the parent's tracker/type/state.
  expect(depsOf(c.branches![0])).toEqual(["*"]);
});

test("Parent lookup applies all child predicates together, then scopes parents and removes duplicates", async () => {
  const e = embedsOf(table(query).markdown)[0];
  const compiled = compileQuery(e.query, ctx);
  const calls: string[] = [];
  const task = (id: string, parent?: string) => ({
    resource: { resourceType: "Task", id, ...(parent ? { partOf: [{ reference: "Task/" + parent }] } : {}) },
  });
  const get = async (path: string) => {
    calls.push(path);
    const params = new URL(path, "http://local/").searchParams;
    expect(params.has(childParam)).toBe(false);
    if (params.has("_text")) {
      expect(params.get("_text")).toBe("External");
      expect(params.get("resolution:missing")).toBe("true");
      expect(params.get("part-of:missing")).toBe("false");
      return {
        resourceType: "Bundle",
        entry: [task("c1", "p1"), task("c2", "p1")],
        link: [{ relation: "next", url: "/fhir?_getpages=second" }],
      };
    }
    if (params.has("_getpages")) return { resourceType: "Bundle", entry: [task("c3", "p2")] };
    if (params.has("tracker")) {
      expect(params.get("_id")).toBe("p1,p2");
      expect(params.get("business-status")).toEndWith("|consensus-review");
      expect(params.get("code")).toEndWith("|project-scope-statement");
      if (params.has("_summary")) return { resourceType: "Bundle", total: 1 };
      return { resourceType: "Bundle", entry: [task("p1")] };
    }
    expect(params.get("_id")).toBe("p1");
    return { resourceType: "Bundle", entry: [task("p1")] };
  };
  const result = await orSearch({ get }, compiled.branches!, compiled.sort, 5, 0);
  expect(result.bundle.total).toBe(1);
  expect(result.bundle.entry[0].resource.id).toBe("p1");
  expect(calls).toHaveLength(5);
});

test("Invalid joins fail closed and empty child sets cannot broaden parent selection", async () => {
  for (const jql of [
    parent + ' AND issueFunction in parentsOf("filter=123")',
    parent + ' AND issueFunction in parentsOf("text ~ foo OR resolution = Unresolved")',
    parent + ' OR issueFunction in parentsOf("status = Review")',
    parent + ' AND issueFunction not in parentsOf("status = Review")',
  ])
    expect(embedsOf(table(jql).markdown)).toHaveLength(0);
  expect(() => compileQuery('hasChild = "status = Review" OR tracker = PSS', ctx)).toThrow();
  expect(() => compileQuery('hasChild = "hasChild = foo"', ctx)).toThrow();
  const bad = "Task?" + new URLSearchParams({ [childParam]: "_include=Task:owner" });
  await expect(
    matchingParents(bad, async () => {
      throw Error("Unexpected read");
    })
  ).rejects.toThrow("simple issue filters");
  const branch = compileQuery('hasChild = "text ~ External"', ctx).branches![0];
  const empty = await orSearch({ get: async () => ({ resourceType: "Bundle" }) }, [branch], "-modified", 10, 0);
  expect(empty.bundle.total).toBe(0);
  const tooMany = Array.from({ length: 1001 }, (_, n) => ({
    resource: { resourceType: "Task", id: "c" + n, partOf: [{ reference: "Task/p1" }] },
  }));
  await expect(matchingParents(branch, async () => ({ resourceType: "Bundle", entry: tooMany }))).rejects.toThrow(
    "Too many"
  );
});
