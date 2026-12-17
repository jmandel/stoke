import { gzipSync } from "node:zlib";
import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { jiraSelection } from "./jiraExport";
import { useContentFixture } from "../../scripts/fixtures/content";

useContentFixture();

function source(restricted = false) {
  const db = new Database(":memory:");
  db.run("create table issues(key text,data text)");
  if (restricted) db.run("create table restricted(key text); insert into restricted values('A-1'),('A-9');");
  for (const key of ["A-1", "A-2", "A-3"]) {
    const security = restricted && key === "A-2" ? { fields: { security: "" }, security_level: "internal" } : {};
    db.run("insert into issues values(?,?)", [key, JSON.stringify({ key, ...security })]);
  }
  return db;
}
test("a restriction in either export wins in either order, even with no matching issue row", () => {
  for (const order of [
    [true, false],
    [false, true],
  ]) {
    const selection = jiraSelection();
    for (const x of order) {
      const db = source(x);
      selection.include(db);
      db.close();
    }
    expect([...selection.byKey.keys()]).toEqual(["A-3"]);
    expect([...selection.excluded].sort()).toEqual(["A-1", "A-2", "A-9"]);
  }
});
test("malformed key pairs halt before planning", () => {
  const db = source();
  db.run("update issues set key='B-4' where key='A-1'");
  expect(() => jiraSelection().include(db)).toThrow(/different key/);
  db.close();
});

test("a BALDEF Draft is a workflow state, only Jira security withholds it", () => {
  const db = new Database(":memory:");
  db.run("create table issues(key text,data text)");
  for (const key of ["BALDEF-1", "BALDEF-2"]) {
    const issue = { key, project: "BALDEF", status: "Draft", security: key === "BALDEF-2" ? "internal" : null };
    db.run("insert into issues values(?,?)", [key, JSON.stringify(issue)]);
  }
  const selection = jiraSelection();
  selection.include(db);
  expect([...selection.byKey.keys()]).toEqual(["BALDEF-1"]);
  expect([...selection.excluded]).toEqual(["BALDEF-2"]);
  db.close();
});

test("raw scheduling comes only from the exact public issue revision in this export", () => {
  const db = source();
  db.run("update issues set data=json_set(data,'$.updated_at','now')");
  db.run("create table raw(id integer primary key, kind text, body blob)");
  const issues = ["A-1", "A-2", "A-3", "A-4"].map((key) => ({
    key,
    fields: {
      updated: key === "A-2" ? "old" : "now",
      customfield_11401: ["one", "two"],
      security: key === "A-3" ? { id: "restricted" } : null,
    },
  }));
  db.run("insert into raw(kind,body) values('search',?)", [gzipSync(JSON.stringify({ issues }))]);
  const selection = jiraSelection();
  selection.include(db);
  expect([...selection.byKey.keys()]).toEqual(["A-1", "A-2"]);
  expect(selection.byKey.get("A-1").scheduling).toEqual(["one", "two"]);
  expect(selection.byKey.get("A-2").scheduling).toBeUndefined();
  expect(selection.excluded.has("A-3")).toBeTrue();
  db.close();
});

test("a ballot code must match the entire cycle and product and be unique",()=>{
 const selection=jiraSelection()
 const record={project:"BALLOT",summary:"Submission : 2026-Jan-A"}
 selection.byKey.set("BALLOT-1",record)
 const definition={project:"BALDEF",key:"BALDEF-1",unmapped_custom_fields:{customfield_11704:"2026-Jan","customfield_11704-child":"A"}}
 selection.byKey.set("BALDEF-1",definition)
 expect(selection.connectBallots().matched).toBe(1)
 expect(record).toHaveProperty("definitionKey","BALDEF-1")
 selection.byKey.set("BALDEF-2",{...definition,key:"BALDEF-2"})
 expect(selection.connectBallots().matched).toBe(0)
 expect(record).not.toHaveProperty("definitionKey")
 selection.byKey.delete("BALDEF-2")
 record.summary+="B"
 expect(selection.connectBallots().matched).toBe(0)
})

test("placement projection discards content after restriction checks and preserves raw ID observations", () => {
  const db = source();
  try {
    db.exec("create table raw(id integer, kind text, key text, body blob)");
    for (const n of [1, 2, 3]) {
      const key = "A-" + n;
      const doc = { key, project: "A", updated_at: "now", work_group: ["pc"], comments: ["omitted"],
        ...(n === 2 && { security_level: "internal" }) };
      db.run("update issues set data=? where key=?", [JSON.stringify(doc), key]);
    }
    const issues = [1, 2, 3].map(n => ({ key: "A-" + n, fields: { updated: "now", ...(n === 3 && { security: "private" }) } }));
    db.run("insert into raw values (1, 'search', 'A:0', ?)", [gzipSync(JSON.stringify({ issues }))]);
    const seen: string[] = [];
    const selection = jiraSelection({ observe: raw => { seen.push(raw.key); } }, "placement");
    selection.include(db);
    expect(seen).toEqual(["A-1"]);
    expect([...selection.byKey.values()]).toEqual([{ key: "A-1", project: "A", updated_at: "now", work_group: ["pc"] }]);
    expect(() => selection.connectBallots()).toThrow("complete Jira records");
  } finally {
    db.close();
  }
});

test("the identity audit replays the same full documents after the export closes", () => {
  const db = source();
  db.run("create table raw(id integer primary key, kind text, body blob)");
  for (const key of ["A-1", "A-2", "A-3", "A-4", "A-5"]) {
    const issue = {
      key, updated_at: "now", comments: [{ text: "A comment" }],
      ...(key === "A-1" && { project: "BALDEF", unmapped_custom_fields: { previous: true } }),
      ...(key === "A-2" && { issue_type: "Ballot Vote", scheduling: ["original"] }),
      ...(key === "A-5" && { security_level: "private" }),
    };
    db.run("delete from issues where key=?", [key]);
    db.run("insert into issues values (?,?)", [key, JSON.stringify(issue)]);
  }
  const issues = [1, 2, 3, 4, 5].map(n => ({
    key: "A-" + n,
    fields: {
      updated: n === 4 ? "old" : "now",
      ...(n === 3 && { security: "private" }),
      customfield_11401: ["new"],
      customfield_11704: { child: { value: "product" } },
      parent: { key: "BALLOT-123" },
    },
  }));
  db.run("insert into raw(kind,body) values('search',?)", [gzipSync(JSON.stringify({ issues }))]);
  const observed: string[] = [];
  const audit = jiraSelection({ observe: row => { observed.push(row.key); } }, "audit");
  const full = jiraSelection();
  full.include(db);
  audit.include(db);
  db.close();
  expect(observed).toEqual(["A-1", "A-2"]);
  expect([...audit.excluded]).toEqual([...full.excluded]);
  expect([...audit.byKey.keys()]).toEqual(["A-1", "A-2", "A-4"]);
  expect(audit.byKey.get("A-1").comments).toBeUndefined();
  const first = [...audit.documents()];
  expect(first).toEqual([...full.byKey.values()]);
  first[0].comments.pop();
  first[0].scheduling.pop();
  expect([...audit.documents()]).toEqual([...full.byKey.values()]);
  expect(() => audit.connectBallots()).toThrow("complete Jira records");
});
