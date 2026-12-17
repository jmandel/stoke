import { SQL } from "bun";
import { expect, test } from "bun:test";
import { EXT } from "../../model";
import { Engine, initialize, seed } from "../store";
import type { Access } from "../store";
import { plan } from "../query";

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)(
  "Task _filter agrees with term search for keys, counts and facets across grants",
  async () => {
    const dsn = new URL(url!);
    const admin = new SQL(url!);
    const name = "task_filter_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    dsn.pathname = "/" + name;
    const db = new SQL(dsn.href);
    const engine = new Engine(db, "http://localhost/fhir");
    const task = (id: string, scope: string, trackers: string[], extra: object = {}) => ({
      scope,
      resource: {
        resourceType: "Task",
        id,
        intent: "order",
        status: "requested",
        extension: !trackers.length
          ? undefined
          : trackers.map((reference) => ({ url: EXT.issueTracker, valueReference: { reference } })),
        ...extra,
      },
    });
    const both = { actor: "reader", epoch: "1", scopes: ["public", "ops"] };
    try {
      await initialize(db);
      const lastModified = "2026-01-01T00:00:00Z";
      await seed(db, [
        task("a", "public", ["Basic/a", "Basic/b/_history/1"], {
          lastModified,
          description: 'One, "Two"',
          businessStatus: {
            coding: [
              { system: "urn:s", code: "Open" },
              { system: "urn:s", code: "Open" },
              { system: "urn:t", code: "Done" },
            ],
          },
        }),
        task("b", "public", [], { status: "completed" }),
        task("c", "ops", ["Basic/b"], {
          lastModified,
          description: "One",
          businessStatus: { coding: [{ code: "open" }] },
        }),
        task("d", "ops", ["Basic/a"], {
          description: "two",
          businessStatus: { coding: [{ system: "urn:t", code: "open" }] },
        }),
      ]);
      const facet = "&_facet=tracker,status,business-status";
      for (const [expr, expected] of [
        ["status eq REQUESTED", "acd"],
        ["status eq |requested", "acd"],
        ["business-status eq urn:S|OPEN", "a"],
        ["business-status eq urn:s|done", ""],
        ["business-status eq urn:t|", "ad"],
        ["business-status eq |OPEN", "c"],
        ["business-status ne open", "a"],
        ["not (business-status eq open)", "b"],
        ["tracker re Basic/b", "ac"],
        ["tracker re Basic/b/_history/1", "a"],
        ["not (tracker re Basic/b)", "bd"],
        ["tracker pr false or business-status pr false", "b"],
        ["not (tracker pr false) and business-status pr true", "acd"],
        ["(tracker re Basic/b or status eq completed) and not (business-status ne open)", "bc"],
        ["summary eq " + JSON.stringify('one, "two"'), "a"],
        ["summary ne ONE", "ad"],
        ["not (summary eq one)", "abd"],
        ["summary pr false or (summary sw one and summary ew one)", "bc"],
        ["summary co one and status ne completed", "ac"],
      ]) {
        const path = "Task?" + new URLSearchParams({ _filter: expr, _sort: "_id" });
        const exact = await engine.search(both, path + "&_summary=false" + facet);
        expect(exact.entry.map((e) => e.resource.id).join(""), expr).toBe(expected);
        const page = await engine.search(both, path + "&_maxresults=50&_count=50&_total=accurate");
        expect(page.entry, expr).toEqual(exact.entry);
        expect(page.total, expr).toBe(expected.length);
        const count = await engine.search(both, path + "&_summary=count" + facet);
        expect(count.total, expr).toBe(expected.length);
        expect(count.meta?.extension, expr).toEqual(exact.meta?.extension);
      }
      const query =
        "Task?" +
        new URLSearchParams([
          ["_filter", "status eq requested"],
          ["_filter", "business-status eq open"],
          ["_sort", "_id"],
        ]);
      const grants: [Access, string][] = [
        [both, "acd"],
        [{ ...both, scopes: ["public"] }, "a"],
        [{ ...both, only: [] }, "a"],
        [{ ...both, only: ["Task/d"] }, "ad"],
      ];
      const recent =
        query.replace("_sort=_id", "_sort=-modified,_id") + "&_count=1&_maxresults=1&_total=accurate";
      const args = new URLSearchParams(recent.split("?")[1]);
      expect(plan("Task", args, undefined, true).leading).toContain("task_counts");
      expect(plan("Task", args, undefined, false).leading).toBeUndefined();
      args.append("_filter", "owner pr false");
      expect(plan("Task", args, undefined, true).leading).toBeUndefined();
      for (const [grant, expected] of grants) {
        const exact = await engine.search(grant, query + "&_summary=false" + facet);
        const count = await engine.search(grant, query + "&_summary=count" + facet);
        expect(exact.entry.map((e) => e.resource.id).join("")).toBe(expected);
        expect(count.total).toBe(expected.length);
        expect(count.meta?.extension).toEqual(exact.meta?.extension);
        // a and c tie on the newest date, d is undated. A short prefix must
        // fall back to the complete order even when it has no matches.
        for (let offset = 0; offset <= expected.length; offset++) {
          const page = await engine.search(grant, recent + "&_offset=" + offset);
          expect(page.total).toBe(expected.length);
          expect(page.entry.map((e) => e.resource.id).join("")).toBe(expected.slice(offset, offset + 1));
        }
      }
    } finally {
      await db.close();
    }
  },
  15000
);
