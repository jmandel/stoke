import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CS_MEETING_LIST, MEETING_EXT } from "./model";
import {
  MY_AGENDA_LIST_CODE,
  fromMyAgendaList,
  isMyAgendaList,
  myAgendaListId,
  sha256Hex,
  toMyAgendaList,
} from "./agendaList";

describe("pure-JS SHA-256 agrees with node:crypto", () => {
  test.each(["", "abc", "cat-aaron-nusstein:whova-ev-septw-202609", "é漢字🙂", "x".repeat(55), "y".repeat(56), "z".repeat(64), "q".repeat(1000)])(
    "%#",
    (s) => expect(sha256Hex(s)).toBe(createHash("sha256").update(s).digest("hex")),
  );
});

describe("My agenda List", () => {
  test("id: per person and meeting, stable, 24 hex, bare or Practitioner/ form", () => {
    const id = myAgendaListId("cat-aaron-nusstein", "whova-ev-septw-202609");
    expect(id).toMatch(/^my-agenda-[a-f0-9]{24}$/);
    expect(id).toBe("my-agenda-" + createHash("sha256").update("cat-aaron-nusstein:whova-ev-septw-202609").digest("hex").slice(0, 24));
    expect(myAgendaListId("Practitioner/cat-aaron-nusstein", "whova-ev-septw-202609")).toBe(id);
    expect(myAgendaListId("someone-else", "whova-ev-septw-202609")).not.toBe(id);
    expect(myAgendaListId("cat-aaron-nusstein", "whova-ev-juned-202606")).not.toBe(id);
  });

  test("builds a plain R4 List and parses it back", () => {
    const r = toMyAgendaList({ who: "p1", meetingId: "whova-ev-m", sessionIds: ["s2", "s1", "s2"] });
    expect(r).toEqual({
      resourceType: "List",
      id: myAgendaListId("p1", "whova-ev-m"),
      status: "current",
      mode: "working",
      code: { coding: [{ system: CS_MEETING_LIST, code: MY_AGENDA_LIST_CODE }] },
      subject: { reference: "Practitioner/p1" },
      extension: [{ url: MEETING_EXT.meeting, valueReference: { reference: "Basic/whova-ev-m" } }],
      entry: [{ item: { reference: "Appointment/s1" } }, { item: { reference: "Appointment/s2" } }],
    });
    expect(isMyAgendaList(r)).toBe(true);
    expect(fromMyAgendaList({ ...r, meta: { versionId: "4" } })).toEqual({ who: "p1", meetingId: "whova-ev-m", sessionIds: ["s1", "s2"], version: "4" });
    const empty = toMyAgendaList({ who: "p1", meetingId: "whova-ev-m", sessionIds: [] });
    expect("entry" in empty).toBe(false);
    expect(fromMyAgendaList(empty)?.sessionIds).toEqual([]);
  });

  test("rejects anything that is not a well-formed My agenda List", () => {
    const r = toMyAgendaList({ who: "p1", meetingId: "m", sessionIds: ["s1"] });
    expect(fromMyAgendaList({ ...r, resourceType: "Basic" })).toBeUndefined();
    expect(fromMyAgendaList({ ...r, code: { coding: [{ system: CS_MEETING_LIST, code: "roster" }] } })).toBeUndefined();
    expect(fromMyAgendaList({ ...r, subject: { reference: "Group/x" } })).toBeUndefined();
    expect(fromMyAgendaList({ ...r, extension: [] })).toBeUndefined();
    expect(fromMyAgendaList({ ...r, extension: [...r.extension, ...r.extension] })).toBeUndefined();
    expect(fromMyAgendaList({ ...r, entry: [{ item: { reference: "Patient/x" } }] })).toBeUndefined();
    expect(fromMyAgendaList({ ...r, entry: [{ item: { reference: "Appointment/../x" } }] })).toBeUndefined();
  });

  test("browser-safe: no node:crypto, Buffer, sealing or SESSION_SECRET", () => {
    const code = readFileSync(new URL("./agendaList.ts", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(code.match(/from\s+"([^"]+)"/g)).toEqual(['from "./model"']);
    for (const banned of ["node:", "Buffer", "calendar/crypto", "SESSION_SECRET", "seal(", "require("]) expect(code).not.toContain(banned);
  });
});
