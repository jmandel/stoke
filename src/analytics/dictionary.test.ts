import { expect, test } from "bun:test";
import { views } from "./catalog";
import { revisionView } from "./revisions";
import { countsView } from "./counts";
import { auditView } from "./history";
import { connections, sampleSql, sections } from "./dictionary";
import { selectOnly } from "./query";

const all = [...views, revisionView, countsView, auditView];
test("Every view has one category, a read-only example and valid join keys", () => {
  const groups = sections(all);
  expect(
    groups
      .flatMap((g) => g.items)
      .map((v) => v.name)
      .sort()
  ).toEqual(all.map((v) => v.name).sort());
  expect(groups.some((g) => g.title === "Other views")).toBe(false);
  const fields = new Map(all.map((v) => [v.name, Object.keys({ ...v.columns, ...v.child })]));
  for (const { name } of all) {
    const sql = sampleSql(name);
    expect(selectOnly(sql, 15)).toContain(sql);
    expect(sql).toContain(name);
    expect(connections(name).length).toBeGreaterThan(0);
    for (const { table, on } of connections(name)) {
      expect(connections(table)).toContainEqual({ table: name, on });
      for (const [, view, column] of on.matchAll(/(\w+)\.(\w+)/g)) expect(fields.get(view)).toContain(column);
    }
  }
  expect(sections([{ name: "new_view" }])[0].items[0].name).toBe("new_view");
});
