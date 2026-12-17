import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reviewTracks } from "./review-tracks";

test("track review distinguishes new pages, moves, deletions and cancellation changes without editing decisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "track-review-"));
  try {
    const file = join(dir, "source.db");
    const db = new Database(file);
    db.exec(`create table pages(id integer primary key, parent_id integer, title text, space_key text, is_deleted integer);
      insert into pages values
      (498537691, null, '2027 - 01 Connectathon 44', 'FHIR', 0),
      (391191767, null, '2026 - 01 Connectathon 41', 'FHIR', 0),
      (510234559, 45974061, 'Connectathon Session Capture 44', 'FHIR', 0),
      (504662051, 498537691, 'CDS Hooks [CANCELLED]', 'FHIR', 0),
      (498545271, 498537691, 'Physical Activity', 'FHIR', 0),
      (504662379, 391191767, 'Clinical Reasoning', 'FHIR', 0),
      (504662088, 9, 'Questionnaires', 'FHIR', 0),
      (515408082, 498537691, 'FAST Consent Management', 'FHIR', 1),
      (10, 504662051, 'Track report', 'FHIR', 0),
      (11, 498537691, 'New track', 'FHIR', 0),
      (12, null, 'Connectathon Session Capture 99', 'FHIR', 0),
      (13, null, '2099 - 05 Connectathon 99', 'FHIR', 0),
      (14, null, 'Workshop - Connectathon 2023-07', 'FHIR', 0);`);
    db.close();
    const report = reviewTracks(file);
    const { added, moved, missing, cancellation } = report.changes;
    expect(added.map(p => p.id)).toEqual([10, 11]);
    expect(moved).toContainEqual(expect.objectContaining({ id: 504662379, event: 498537691, currentEvent: 391191767 }));
    expect(moved).toContainEqual(expect.objectContaining({ id: 504662088, currentEvent: null }));
    expect(missing.map(p => p.id)).toContain(515408082);
    expect(missing.map(p => p.id)).not.toContain(504662379);
    expect(cancellation.map(p => [p.id, p.cancelled]).sort()).toEqual([[498545271, false], [504662051, true]]);
    expect(report.candidates.captures.map(p => p.id)).toEqual([12]);
    expect(report.candidates.events.map(p => p.id)).toEqual([13]);
    expect(reviewTracks(file)).toEqual(report);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
