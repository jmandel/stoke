import { expect, test } from "bun:test";
import { expandSearch } from "./engine-capacity-expand";
import { expansionStats, previewStats } from "./engine-capacity-report";
import type { ResultGroup } from "../client/discovery";
import type { Space } from "../src/model";

const context = {
  spaces: [{ key: "OO", id: "cf-oo", name: "Orders and Observations" } as Space],
  users: new Map(),
  trackers: [],
  me: "reader",
};
const signal = new AbortController().signal;
const hit = (id: number) => ({ to: "/p/test/" + id, title: "Private title", context: "" });
const group: ResultGroup = {
  kind: "pages",
  label: "Pages",
  hits: [hit(1)],
  overflow: [hit(2)],
  next: 0,
  titleNext: 20,
  body: true,
};
const global = { failed: [], groups: [group] };

test("follow the selected scope and independent title and body positions, excluding buffered rows from timings", async () => {
  let ms = 100;
  const calls: string[] = [];
  const expansion = await expandSearch(
    "space:OO quorum",
    global,
    5,
    signal,
    context,
    async (s) => {
      calls.push([s.space, s.q, s.mode, s.body, s.start].join("/"));
      ms += 20;
      return { hits: [hit(s.start === 40 ? 4 : 3)], more: true };
    },
    () => ms,
  );
  expect(calls).toEqual([
    "OO/quorum/pages/false/20",
    "OO/quorum/pages/true/0",
    "OO/quorum/pages/false/40",
    "OO/quorum/pages/true/20",
  ]);
  expect(expansion).toEqual({
    kind: "pages",
    buffered: 1,
    rounds: [
      { ms: 40, added: 1, sources: 2 },
      { ms: 40, added: 1, sources: 2 },
    ],
  });
  const action = {
    kind: "discovery",
    ms: 140,
    lag: 0,
    j: 0,
    preview: { changes: 0, first: 12, stable: 18, complete: 60 },
    expansion,
  };
  expect(previewStats([action]).completeP95).toBe(60);
  expect(expansionStats([action])).toEqual([
    { kind: "pages", actions: 1, buffered: 1, rounds: 2, sources: 4, empty: 0, added: 2, p95: 40 },
  ]);
});

test("a later page may be all duplicates or fail, and a local reveal must not issue another request", async () => {
  const fail = async () => {
    throw Error("timeout");
  };
  expect(await expandSearch("q", { failed: [], groups: [] }, 0, signal, context, fail)).toBeUndefined();
  const local = { ...global, groups: [{ ...group, titleNext: undefined, next: undefined }] };
  expect(await expandSearch("q", local, 1, signal, context, fail)).toEqual({
    kind: "pages",
    buffered: 1,
    rounds: [],
  });
  await expect(expandSearch("q", global, 1, signal, context, fail)).rejects.toThrow("timeout");
  const expansion = await expandSearch("q", global, 7, signal, context, async () => ({
    hits: [hit(1)],
    more: false,
  }));
  expect(expansionStats([{ kind: "discovery", ms: 50, lag: 0, j: 0, expansion }])[0]).toMatchObject({
    rounds: 1,
    empty: 1,
    added: 0,
  });
});

test("directory capabilities enable home searches and preserve both windows on promotion from All", async () => {
  const { applyDirectoryHeaders } = await import("../client/api");
  const { compile } = await import("../client/issues/query");
  const homes = { ...context, spaces: [{ ...context.spaces[0], homeUnit: "oo" }] };
  applyDirectoryHeaders(new Headers({
    "x-stoke-issue-filter": "1", "x-stoke-bounded-search": "3",
    "x-stoke-excerpts": "1", "x-stoke-cursor-excerpts": "1",
  }));
  try {
    expect(compile('responsible = "OO"', homes).query).toContain("responsible-unit");
    const requests: [boolean | undefined, number | undefined][] = [];
    await expandSearch("space:OO minutes 2026", {
      failed: [], groups: [{ ...group, titleNext: undefined, overflow: [] }],
    }, 0, signal, homes, async (s, _signal, _context, _cursor, count) => {
      requests.push([s.body, count]);
      return { hits: [hit(1), hit(2)], more: false };
    });
    expect(requests).toEqual([[false, 100], [true, 40]]);
  } finally {
    applyDirectoryHeaders(new Headers());
  }
});
