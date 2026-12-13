import { expect, test } from "bun:test";
import { analyticsTarget } from "./analytics";

const origin = "https://demo.example";
const common = {
  generation: "1797176170252-0c6cc4d3",
  snapshot: "2026-12-13T16:12:00.300Z",
  sql: "SELECT * FROM issues",
  href: "/analytics?view=issues",
};
test("Agent can download a pinned table and recover edits without a write token", () => {
  const t = analyticsTarget({
    ...common,
    source: {
      name: "issues",
      title: "Issues",
      rows: 13,
      bytes: 1024,
      parquet: "/analytics/files/" + common.generation + "/issues.parquet",
    },
    chart: { title: "Test", fields: ["id"], code: "{incomplete", dirty: true },
  });
  const prompt = t.prompt({ origin, task: "Investigate" });
  expect(prompt).toContain(t.curl(origin));
  expect(prompt).toContain("generation=" + common.generation);
  expect(prompt).toContain("13 rows");
  expect(prompt).toContain("unapplied changes");
  expect(prompt).toContain("{incomplete");
  expect(prompt).not.toContain("Bearer");
  expect(prompt).toContain("Investigate");
});
test("Ad hoc SQL and saved Libraries resolve inputs through the catalog", () => {
  const t = analyticsTarget({
    ...common,
    source: { name: "saved_123", title: "Saved", definition: "/fhir/Library/123" },
  });
  const prompt = t.prompt({ origin });
  expect(prompt).not.toContain("saved_123.parquet");
  expect(prompt).toContain(origin + "/fhir/Library/123");
  expect(prompt).toContain("SELECT * FROM issues");
  expect(prompt).toContain("no precomputed file");
});
test("Work group prompts give agents a reproducible local join across one snapshot", () => {
  const inputs = ["issues", "transitions"].map(name => ({
    name, title: name, rows: 12, parquet: "/analytics/files/" + common.generation + "/" + name + ".parquet"
  }));
  const prompt = analyticsTarget({
    ...common, inputs, source: {name:"wg_flow", title:"Decision flow"},
    href:"/analytics?dashboard=flow",
  }).prompt({origin});
  for(const input of inputs){
    expect(prompt).toContain(origin + input.parquet);
    expect(prompt).toContain('CREATE VIEW "' + input.name + '"');
  }
  expect(prompt).toContain("wg_flow");
  expect(prompt).not.toContain("/analytics/query");
});
