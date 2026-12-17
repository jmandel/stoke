import { describe, expect, test } from "bun:test";
import type { Space } from "../../src/model";
import {
  chooseSpace,
  deletion,
  type Edit,
  imeDeletion,
  matchingSpaces,
  parseScope,
  removeScope,
  scopeTokens,
  spaceDestination,
  toggleSpace,
} from "./scope";

const space = (key: string, name: string) => ({
  key,
  name,
  id: key,
  description: "",
  color: "",
  trackers: [],
  members: [],
});
const fhir = space("FHIR", "FHIR");
const infra = space("FHIRI", "FHIR Infrastructure");
const fmg = space("FMG", "FHIR Management Group");
const oo = space("OO", "Orders and Observations");
const spaces = [fhir, infra, fmg, oo];
const edit = (raw: string, change: Edit) => raw.slice(0, change.start) + change.text + raw.slice(change.end);
const token = (raw: string) => scopeTokens(raw, spaces)[0];

describe("space scope", () => {
  test("accepts spelling variants and preserves the real routing key", () => {
    for (const query of ["minutes space:FHIR-I", "SPACE:fhiri minutes", "space:fhiri minutes"])
      expect(parseScope(query, spaces)).toEqual({ text: "minutes", space: infra, selected: [infra] });
    expect(parseScope("space:FHIR Infrastructure", spaces)).toEqual({
      text: "Infrastructure",
      space: fhir,
      selected: [fhir],
    });
    expect(parseScope("space:OO ballot", spaces)).toEqual({ text: "ballot", space: oo, selected: [oo] });
    expect(parseScope("space:Orders & Observations ballot", spaces)).toEqual({
      text: "ballot",
      space: oo,
      selected: [oo],
    });
    expect(parseScope("wg space:FMG publication", spaces)).toEqual({
      text: "wg publication",
      space: fmg,
      selected: [fmg],
    });
    expect(parseScope("workspace:OO", spaces)).toEqual({ text: "workspace:OO", selected: [] });
  });
  test("one comma-separated qualifier is a union, partial lists fail closed", () => {
    for (const raw of ["space:oo,fhir,fhir-i ballot", "ballot spaces:OO,FHIR,FHIRI"])
      expect(parseScope(raw, spaces)).toEqual({ text: "ballot", selected: [oo, fhir, infra] });
    expect(parseScope("space:OO,OO", spaces).selected).toEqual([oo]);
    for (const raw of ["space:OO,", "space:OO,fhir-", "space:oo,unknown", "space:,FMG"]) {
      expect(parseScope(raw, spaces).invalid).toBeTruthy();
      expect(parseScope(raw, spaces).selected).toEqual([]);
    }
  });
  test("never broadens partial, duplicate or unknown qualifiers", () => {
    for (const query of ["space:", "space:o", "space:FHIR-", "space:nonesuch", "space:FMG space:OO"]) {
      expect(parseScope(query, spaces).invalid).toBeTruthy();
    }
    expect(parseScope("space:fhiri", [...spaces, space("FHIR-I", "Other")]).invalid).toBeTruthy();
  });
  test("matches by code and name, then promotes current and frequent spaces", () => {
    expect(matchingSpaces("fhir-", spaces)).toEqual([infra]);
    expect(matchingSpaces("fhir-i", spaces)[0]).toBe(infra);
    expect(matchingSpaces("orders", spaces)).toEqual([oo]);
    expect(matchingSpaces("", spaces, "OO", ["FMG"]).slice(0, 2)).toEqual([oo, fmg]);
    expect(matchingSpaces("fhir", spaces, "FMG")[0]).toBe(fhir);
  });
});

describe("editing", () => {
  const raw = "minutes space:FHIR-I";
  const t = token(raw);
  test("appends, replaces, clears without consuming neighboring words", () => {
    expect(edit("minutes", chooseSpace("minutes", undefined, infra))).toBe(raw);
    expect(edit(raw, chooseSpace(raw, t, oo))).toBe("minutes space:OO");
    for (const query of ["space:OO minutes", "minutes space:OO today", "minutes space:OO"])
      expect(edit(query, removeScope(query, token(query)))).toBe(query.replace(/space:OO ?/, ""));
  });
  test("Backspace and Delete remove value then key, retaining preceding space", () => {
    for (const backward of [true, false]) {
      const pos = backward ? t.end : t.start;
      const step = edit(raw, deletion(raw, t, pos, pos, backward)!);
      expect(step).toBe("minutes space:");
      expect(edit(step, deletion(step, token(step), step.length, step.length, backward)!)).toBe("minutes ");
    }
  });
  test("toggle, completion and erasure act on individual values", () => {
    let q = "space:OO minutes";
    q = edit(q, toggleSpace(q, token(q), infra));
    expect(q).toBe("space:OO,FHIR-I minutes");
    q = edit(q, deletion(q, token(q), token(q).end, token(q).end, true)!);
    expect(q).toBe("space:OO, minutes");
    q = edit(q, chooseSpace(q, token(q), fmg));
    expect(q).toBe("space:OO,FMG minutes");
    q = edit(q, toggleSpace(q, token(q), oo));
    expect(q).toBe("space:FMG minutes");
    expect(edit(q, toggleSpace(q, token(q), fmg))).toBe("minutes");
  });
  test("ordinary interior and partial selection edits are native", () => {
    expect(deletion(raw, t, t.start + 8, t.start + 8, true)).toBeUndefined();
    expect(deletion(raw, t, t.start + 8, t.end, false)).toBeUndefined();
    expect(deletion("space:F", token("space:F"), 7, 7, true)).toBeUndefined();
  });
  test("recognizes one-character Gboard edits without claiming unrelated composition", () => {
    const next = raw.slice(0, -1);
    const step = edit(next, imeDeletion(raw, next, t, next.length)!);
    expect(step).toBe("minutes space:");
    expect(edit(step.slice(0, -1), imeDeletion(step, step.slice(0, -1), token(step), step.length - 1)!)).toBe(
      "minutes ",
    );
    expect(imeDeletion(raw, raw.slice(0, -2), t, next.length - 1)).toBeUndefined();
    expect(imeDeletion(raw, raw.replace("FHIR", "FIR"), t, t.end - 5)).toBeUndefined();
  });
});

test("switching spaces carries the area without leaking filters or a stale call", () => {
  expect(spaceDestination("/s/FHIRI/calendar?view=agenda&date=2026-12-14&call=abc&q=SDC", "OO")).toBe(
    "/s/OO/calendar?date=2026-12-14&view=agenda",
  );
  expect(spaceDestination("/s/FHIRI/issues?q=x", "OO")).toBe("/s/OO/issues");
  expect(spaceDestination("/s/FHIRI/pages", "OO")).toBe("/s/OO/pages");
  expect(spaceDestination("/pages/1", "OO")).toBe("/s/OO");
});
