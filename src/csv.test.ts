import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "./analytics/query";
import { csvCell, plainCsv, toCsvRows } from "./csv";
import { columnsFor, rowsFor, toCsv } from "./forms/summary";

const formulas = ["=1+1", "+1+1", "-1+1", "@SUM(A1)", " =1+1", "\t=1+1", "\r=1+1", "\n =1+1", "\u00a0@x", '=HYPERLINK("x")'];
const plain = ["", "a=b", "FHIR-1", "-5", "+5", "-1.5e-7", "2026-01-01", "  text", "NULL"];

test("C5 L-1: a cell never starts a formula, and numbers and other text stay as they are", () => {
  for (const s of formulas) expect([s, csvCell(s).replace(/^"/, "")[0]]).toEqual([s, "'"]);
  for (const s of plain) expect(csvCell(s)).toBe(s);
  expect(csvCell(-5)).toBe("-5");
  expect(csvCell(null)).toBe("");
  // The chart builder's export, with a column named by the query.
  expect(toCsvRows([["=cmd", "n"], ["\t=1", -2], ['say "hi"', null]])).toBe("'=cmd,n\r\n'\t=1,-2\r\n\"say \"\"hi\"\"\",");
});

test("C5 L-1: form responses are exported without formulas, after spaces too", () => {
  const q = { resourceType: "Questionnaire", status: "active", url: "https://example.org/q", version: "1", item: [{ linkId: "a", type: "string", text: "\t=title" }] } as any;
  const qr = (valueString: string) => ({ resourceType: "QuestionnaireResponse", status: "completed", questionnaire: "https://example.org/q|1", item: [{ linkId: "a", answer: [{ valueString }] }] }) as any;
  const csv = toCsv(columnsFor([q]), rowsFor(formulas.map(qr)), () => " =author");
  expect(csv).toStartWith("Response,Status,Author,Authored,Form version,'\t=title\r\n");
  expect(csv.split("' =author,,1,")).toHaveLength(formulas.length + 1);
  for (const cell of csv.split("' =author,,1,").slice(1)) expect(cell).toMatch(/^"?'/);
});

test("C5 L-1: CSV from another program keeps everything but its formulas", () => {
  expect(plainCsv('a,=b\n=1+1," =x, ""y"""\n-5,"",,"p\n=q","\r=1"\n')).toBe('a,\'=b\n\'=1+1,"\' =x, ""y"""\n-5,"",,"p\n=q","\'\r=1"\n');
});

test.skipIf(!Bun.which("duckdb") || !Bun.which("bwrap"))("C5 L-1: $sql-run neutralizes formulas in CSV only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stoke-csv-")), file = join(dir, "tables.db");
  try {
    const made = Bun.spawnSync(["duckdb", "-no-init", file, "-c", "create table t as select '=1+1' as title, E'\\t@x, y' as tab, -5 as n"]);
    expect(made.exitCode).toBe(0);
    const sql = 'select title, tab, n, title as "=col" from t';
    expect(await query(file, sql, 10, "csv", { authenticated: true })).toBe("title,tab,n,'=col\n'=1+1,\"'\t@x, y\",-5,'=1+1\n");
    expect(JSON.parse(await query(file, sql, 10, "json", { authenticated: true }))[0].title).toBe("=1+1");
  } finally {
    rmSync(dir, { recursive: true });
  }
});
