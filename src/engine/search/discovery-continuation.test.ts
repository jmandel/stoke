import { appendResults, discover, globalSearch, hasMore, pagingFailure } from "../../../client/discovery";
import { ApiError } from "../../../client/api";
import { SYS_ISSUE_KEY } from "../../model";

import { describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { seed } from "../store";
import { idsOf, searchFixture } from "./search-fixture";

// Check the ordering and membership that feed discovery, independently of
// any UI reordering within a window. A pinned search and a fresh offset
// request have different contracts once the indexed resources change.
describe.skipIf(!process.env.ENGINE_TEST_DB)("discovery continuations", () => {
  const fixture = searchFixture();
  for (const kind of ["Composition", "Task"] as const) {
    test(kind + " title and phrase union survives edits and rejects changed access", async () => {
      const page = kind === "Composition";
      const field = page ? "title" : "summary";
      const date = page ? "date" : "modified";
      const key = (id: string) => kind + "/" + id;
      const grant = { actor: "reader", epoch: "1", scopes: ["public", "private"], only: [key("d")] };
      const make = (id: string, label: string, words: string, stamp = "2026-12-01T12:00:00Z") => ({
        resourceType: kind, id,
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + words + "</div>" },
        ...(page
          ? { title: label, date: stamp, status: "final", type: { coding: [{ code: "wiki-page" }] }, author: [{ display: "Author" }] }
          : { description: label, lastModified: stamp, status: "requested", intent: "order" }),
      });
      await seed(fixture.db, [
        { scope: "private", resource: make("hidden", "review minutes", "review minutes", "2026-12-31T12:00:00Z") },
        { scope: "public", resource: make("a", "review minutes", "review minutes") },
        { scope: "public", resource: make("b", "review minutes", "unrelated") },
        { scope: "public", resource: make("c", "decision", "review minutes") },
        { scope: "private", resource: make("d", "review minutes", "review minutes") },
        { scope: "public", resource: make("e", "decision", "review minutes") },
        { scope: "public", resource: make("split", "review", "minutes") },
        { scope: "public", resource: make("gap", "other", "review draft minutes") },
      ]);
      const query = new URLSearchParams({
        _filter: field + ' co "review minutes" or _text phrase "review minutes"',
        _sort: "-" + date + ",_id", _count: "2", _elements: page ? "title" : "description",
      });
      const path = kind + "?" + query;
      const read = (url: string) => fixture.engine.search(grant, url);
      const fresh = (offset: number) => read(path + "&_total=none&_maxresults=2&_offset=" + offset);
      const first = await read(path);
      expect(first.total).toBe(5);
      expect(idsOf(first)).toEqual(["a", "b"]);
      expect(idsOf(await fresh(2))).toEqual(["c", "d"]);
      const next = first.link.find(l => l.relation === "next")!.url;
      // An unseen match moves ahead of the first page and another loses
      // its only evidence. Neither edit may change the pinned second page.
      await transaction(fixture.db, { actor: "writer", scope: "public" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [
          make("e", "review minutes", "review minutes", "2026-12-25T12:00:00Z"),
          make("c", "revised", "unrelated"),
        ].map(resource => ({ request: { method: "PUT", url: key(resource.id) }, resource })),
      });
      expect(idsOf(await fresh(0))).toEqual(["e", "a"]);
      expect(idsOf(await fresh(2))).toEqual(["b", "d"]);
      const second = await read(next);
      expect(idsOf(second)).toEqual(["c", "d"]);
      expect(second.entry[0].resource[page ? "title" : "description"]).toBe("decision");
      expect(idsOf(await read(next))).toEqual(["c", "d"]);
      const last = await read(second.link.find(l => l.relation === "next")!.url);
      expect(idsOf(last)).toEqual(["e"]);
      expect(last.link.some(l => l.relation === "next")).toBe(false);
      const revoked = { ...grant, only: [] };
      const res = await fixture.engine.handle(new Request(next), revoked);
      expect(res.status).toBe(410);
      expect(idsOf(await fixture.engine.search(revoked, path + "&_offset=2"))).toEqual(["b"]);
    });
  }
});

// Exercise the actual HTTP cursor link, projection and excerpt paths, not
// an offset simulator. This server only listens on a disposable loopback port.
describe.skipIf(!process.env.ENGINE_TEST_DB)("native discovery promotion", () => {
  const fixture = searchFixture();
  for (const kind of ["pages", "issues"] as const) {
    test(kind + " refreshes the preview once, then pins title and body independently", async () => {
      const pages = kind === "pages";
      const type = pages ? "Composition" : "Task";
      const id = (n: number) => "result-" + String(n).padStart(3, "0");
      const make = (n: number, update = false) => {
        const stamp = update ? "2026-12-25T00:00:00Z" : "2026-12-01T00:00:00Z";
        const title = (n < 60 || update ? "review minutes " : "decision ") + n;
        const text = "review minutes evidence " + n;
        return {
          resourceType: type, id: id(n),
          text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + text + "</div>" },
          ...(pages
            ? { title, date: stamp, status: "final", type: { coding: [{ code: "wiki-page" }] }, author: [{ display: "Author" }] }
            : { description: title, note: [{ text }], lastModified: stamp, status: "requested", intent: "order",
                identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-" + n }] }),
        };
      };
      await seed(fixture.db, Array.from({ length: 110 }, (_, n) => ({ scope: n === 0 ? "private" : "public", resource: make(n) })));
      const grant = { actor: "reader", epoch: "1", scopes: ["public", "private"] };
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch: req => fixture.engine.handle(req, grant),
      });
      try {
        const paths: string[] = [];
        const get = async (path: string) => {
          if (!path.startsWith(type + "?")) return { resourceType: "Bundle", entry: [] };
          paths.push(path);
          const response = await fetch(new URL("/fhir/" + path, server.url));
          const data = await response.json();
          if (!response.ok) throw new ApiError(response.status, data);
          return data;
        };
        const signal = new AbortController().signal;
        const context = { me: "", spaces: [], users: new Map(), trackers: [], excerpts: true };
        const options = { ...context, bounded: true, serverExcerpts: true, issueDiscovery: true };
        const search = { mode: "all" as const, q: "review minutes" };
        const initial = await globalSearch(search.q, signal, context, undefined, {
          ...options, get, agenda: async () => ({ calls: [], owners: [] } as any),
        });
        let group = initial.groups.find(g => g.kind === kind)!;
        const more = () => appendResults(group, search, signal, context, (s, _, __, cursor, pinnedCount) =>
          discover(s, [], context.users, get, { ...options, cursor, pinnedCount }), true);
        group = await more();
        expect(paths.length).toBe(1);
        expect(paths[0]).toContain("_maxresults=21");
        expect(group.hits).toHaveLength(20);
        const stable = group.hits.filter(h => h.title !== "review minutes 0");
        grant.scopes = ["public"];
        const promote = (n: number) => transaction(fixture.db, { actor: "writer", scope: "public" }, {
          resourceType: "Bundle", type: "transaction",
          entry: [{ request: { method: "PUT", url: type + "/" + id(n) }, resource: make(n, true) }],
        });
        await promote(100);
        group = await more();
        expect(paths.slice(1).map(p => p.includes("_maxresults"))).toEqual([false, false]);
        expect(paths.some(p => p.includes("_stoke-excerpt=true"))).toBeTrue();
        expect(group.hits.slice(0, stable.length)).toEqual(stable);
        expect(group.hits.map(h => h.title)).toContain("review minutes 100");
        expect(group.cursor).toBeDefined();
        expect(group.titleCursor).toBeDefined();
        await promote(101);
        while (group.overflow?.length) group = await more();
        grant.epoch = "2";
        await more().then(() => { throw Error("Expected an expired search"); }, e =>
          expect(pagingFailure(e)).toEqual({ message: "This search expired.", restart: true }));
        grant.epoch = "1";
        for (let i = 0; i < 10 && hasMore(group); i++) group = await more();
        expect(hasMore(group)).toBeFalse();
        expect(paths.slice(3).every(p => p.startsWith(type + "?_cursor="))).toBeTrue();
        expect(new Set(group.hits.map(h => h.to)).size).toBe(109);
        expect(group.hits.length).toBe(109);
        expect(group.hits.map(h => h.title)).not.toContain("review minutes 0");
        expect(group.hits.find(h => h.title === "decision 101")?.excerpt).toContain("review minutes evidence 101");
      } finally {
        await server.stop(true);
      }
    });
  }
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("date-ordered Composition snapshots", () => {
  const fixture = searchFixture();
  test("title and text plans agree with general sorting through exclusions, grants and ties", async () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({
      scope: i % 4 ? "public" : "private",
      resource: {
        resourceType: "Composition", id: "plan-" + i, status: "final",
        date: i % 2 ? "2026-08-01T12:00:00Z" : "2026-08-01T13:00:00+01:00",
        title: i % 3 ? "Planning minutes" : "Planning agenda",
        type: { coding: [{ code: "wiki-page" }] },
        subject: { reference: "Group/" + (i % 3 ? "a" : "b") },
        author: [{ display: "Author" }],
        ...(i % 5 === 0 ? { category: [
          { coding: [{ code: "review" }] },
          { coding: [{ system: "urn:demo", code: "archived" }] },
        ] } : {}),
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Planning minutes</div>' },
      },
    }));
    await seed(fixture.db, rows);
    const grant = { actor: "reader", epoch: "1", scopes: ["public", "private"], only: ["Composition/plan-4"] };
    const base = "Composition?_sort=-date,_id&_elements=title&_count=3&type=wiki-page&status=final,amended&";
    for (const term of [
      "title:contains=planning&category:not=archived",
      "title:contains=planning&title:contains=agenda,minutes&category:not=urn:demo|archived",
      "_text=planning&category:not=archived,other",
      "_text=%22planning+minutes%22&category:not=archived",
      "title:contains=plan&subject=Group/a&category:not=archived",
      "_text=planning&_text=minutes&category:not=archived",
      "title:contains=planning&_text=minutes&category:not=archived",
    ]) {
      const ids = async (total: string) => {
        let path = base + term + "&_total=" + total;
        const ids: string[] = [];
        while (path) {
          const page = await fixture.engine.search(grant, path);
          ids.push(...idsOf(page));
          path = page.link.find(l => l.relation === "next")?.url ?? "";
        }
        return ids;
      };
      const expected = rows
        .filter(({ scope, resource: r }) => !r.category && (scope === "public" || r.id === "plan-4")
          && (!term.includes("subject=") || r.subject.reference === "Group/a"))
        .map(({ resource }) => resource.id).sort();
      expect(await ids("none")).toEqual(expected);
      expect(await ids("accurate")).toEqual(expected);
    }
  });
});
