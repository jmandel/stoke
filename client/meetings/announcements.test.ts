import { describe, expect, test } from "bun:test";
import type { MeetingSession } from "../../src/meetings/model";
import {
  announcementKind,
  announcementsBySession,
  announcementsForDay,
  clockMinute,
  collapseSeries,
  groupAliases,
  groupsIn,
  matchAnnouncements,
  seriesKeyOf,
  splitAnnouncement,
} from "./announcements";
import { detectQuarterSlots } from "./helpers";

// Fixtures shaped like the September 2026 WGM (America/New_York, EDT = UTC-4) and
// June 2026 DevDays (America/Chicago, CDT = UTC-5). Subjects are the real ones.
const NY = "America/New_York";
let n = 0;
function s(title: string, localDay: string, hhmm: string, tracks: string[], offset = 4): MeetingSession {
  const [h, m] = hhmm.split(":").map(Number);
  const start = new Date(Date.UTC(+localDay.slice(0, 4), +localDay.slice(5, 7) - 1, +localDay.slice(8), h + offset, m)).toISOString();
  const id = `s${++n}`;
  return {
    id,
    eventId: "ev",
    sessionId: id,
    meetingId: "whova-ev-ev",
    title,
    status: "fulfilled",
    kind: "wgm",
    start,
    end: new Date(Date.parse(start) + 90 * 60000).toISOString(),
    minutesDuration: 90,
    tracks: tracks.map((t) => ({ id: "t-" + t, name: t })),
    speakers: [],
  } as MeetingSession;
}
const post = (id: string, ts: number, body: string) => ({ id, sent: new Date(ts * 1000).toISOString(), body });

const Q = ["09:00", "11:00", "13:45", "15:30"];
const wgDays = ["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24"];
// Every day/quarter gets filler sessions so quarter detection sees a real WGM grid.
const filler = wgDays.flatMap((d) => Q.map((q, i) => s(`Filler ${d} Q${i + 1}`, d, q, ["FM"])));
const ooTueQ2 = s("Orders and Observations (OO) Hosting: CDS", "2026-09-22", "11:00", ["OO", "CDS"]);
const ooTueQ3 = s("Orders and Observations (OO)", "2026-09-22", "13:45", ["OO"]);
const peWedQ1 = s("Patient Empowerment (PE) Hosting: PH", "2026-09-23", "09:00", ["PE", "PH"]);
const cgpWedQ4 = s("Cross Group Projects (CGP) Hosting: II", "2026-09-23", "15:30", ["CGP", "II"]);
const devWedQ4 = s("Devices (Dev)", "2026-09-23", "15:30", ["Dev"]);
const secMonQ3 = s("Security (Sec)", "2026-09-21", "13:45", ["Sec"]);
const freeEd = s("FREE EDUCATION - Beyond RAG: An LLM With Receipts", "2026-09-22", "09:00", ["Free Education"]);
const icMon = s("International Council", "2026-09-21", "13:45", ["International Council"]);
const wgm = [...filler, ooTueQ2, ooTueQ3, peWedQ1, cgpWedQ4, devWedQ4, secMonQ3, freeEd, icMon];
const wgmMeeting = { startDate: "2026-09-19", endDate: "2026-09-24", timezone: NY };
const wgmCtx = { meeting: wgmMeeting, sessions: wgm, quarters: detectQuarterSlots(wgm, NY, "wgm") };

const wgmPosts = [
  post("kbyg1", 1788354002, "Know Before You Go\n\nThe Connectathon and WGM are right around the corner."),
  post("kbyg2", 1789567204, "See you soon! Details to Know Before You Go\n\nOur bags are packed."),
  post("brr", 1790016400, "BR&R Cancelled Monday Q4 and Tuesday Q3\n\nBR&R Cancelled Monday Q4 and Tuesday Q3"),
  post("ic", 1790017746, "International Council Q4 Cancelled for Today\n\nPlease be advised International Council's Monday Q4 session has been\ncancelled."),
  post("ph", 1790017970, "(PH) WG - Joining (OO) for Tues Q2 & Cancelling Wednesday Q1\n\nPlease be advised that Public Health will be joining Orders & Observations."),
  post("sec", 1790018926, "Security has cancelled, Monday Q4\n\nSecurity has cancelled, Monday Q4"),
  post("free", 1790080147, 'Free Education session happening at 9am!\n\nPlease be advised there is a Free Education session happening today at 9am in\nLinden Oak titled "Beyond RAG: An LLM With Receipts".'),
  post("ii", 1790163800, "(II) WG Joining CGP for Wednesday Q4\n\nPlease be advised that (II) WG will be joining CGP for today's Q4 session."),
  post("dev", 1790189322, "DEV Cancelling Wednesday Q4 Session\n\nPlease be advised Devices is cancelling their Q4 session for today."),
  post("pie", 1790191001, "PIE Cancelling Thursday Q1\n\nPlease be advised that PIE is cancelling their Thursday Q1 session for\ntomorrow."),
  post("survey", 1790881320, "Reminder: Take the Participant Survey! Plus, Plenary & General Sessions Slide Decks & Recordings Now Available\n\nThank you."),
];

describe("announcement text", () => {
  test("subject is the first line; a body that only repeats it is dropped", () => {
    expect(splitAnnouncement("\nBR&R Cancelled Monday Q4\n\nBR&R Cancelled Monday Q4")).toEqual({ subject: "BR&R Cancelled Monday Q4", body: "" });
    expect(splitAnnouncement("Parking at the hotel\n\nStop by the desk.")).toEqual({ subject: "Parking at the hotel", body: "Stop by the desk." });
  });
  test("kinds and series", () => {
    expect(announcementKind("SD Cancelling Thursday Q2 Session")).toBe("cancelled");
    expect(announcementKind("Time change for: FHIR Batch Jobs")).toBe("moved");
    expect(announcementKind("(II) WG Joining CGP for Wednesday Q4")).toBe("joining");
    expect(announcementKind("PH joins OO for Tuesday Q2")).toBe("joining");
    expect(announcementKind("Joint Session: OO and CDS")).toBe("general");
    expect(announcementKind("Massage Chairs Now Available!")).toBe("general");
    expect(seriesKeyOf("Final Details | Know Before You Go")).toBe(seriesKeyOf("What You Need To Know Before You Go"));
    expect(seriesKeyOf("Massage Chairs Now Available!")).toBe(seriesKeyOf("Massage chairs now available"));
  });
  test("work groups: exact codes, (CODE), full names and session-derived aliases without 3-letter prefix false positives", () => {
    const names = ["OO", "PH", "Dev", "Sec", "Con", "Pub", "ITS", "International Council", "CGP", "II", "BR&R", "TI", "FM"];
    const aliases = groupAliases(wgm);
    expect(groupsIn("(PH) WG - Joining (OO) for Tues Q2", names, aliases)).toEqual(["PH", "OO"]);
    expect(groupsIn("Security has cancelled, Monday Q4", names, aliases)).toEqual(["Sec"]);
    expect(groupsIn("Please be advised Devices is cancelling", names, aliases)).toEqual(["Dev"]);
    expect(groupsIn("Orders & Observations Q2 Cancelled", names, aliases)).toEqual(["OO"]);
    expect(groupsIn("International Council Q4 Cancelled for Today", names, aliases)).toEqual(["International Council"]);
    expect(groupsIn("BR&R Cancelled Monday Q4", names, aliases)).toEqual(["BR&R"]);
    expect(groupsIn("Free HL7 40th anniversary shirts! Today", names, aliases)).toEqual([]);
    // Regression: 3-letter WG codes must never prefix-match unrelated English words
    expect(groupsIn("DevDays developer conference second public session itself", names, aliases)).toEqual([]);
  });
  test("clockMinute rejects invalid 12-hour times like 15pm and 23am", () => {
    expect(clockMinute("at 9am")).toBe(9 * 60);
    expect(clockMinute("at 12pm")).toBe(12 * 60);
    expect(clockMinute("at 12am")).toBe(0);
    expect(clockMinute("at 1130am")).toBe(11 * 60 + 30);
    expect(clockMinute("at 1:30")).toBe(13 * 60 + 30);
    expect(clockMinute("at 13:30")).toBe(13 * 60 + 30);
    expect(clockMinute("at 15pm")).toBeUndefined();
    expect(clockMinute("at 23am")).toBeUndefined();
    expect(clockMinute("at 0am")).toBeUndefined();
    expect(clockMinute("at 0pm")).toBeUndefined();
    expect(clockMinute("at 24:00")).toBeUndefined();
    expect(clockMinute("at 10:65")).toBeUndefined();
  });
});

describe("announcement matching regressions", () => {
  test("does not split multi-word WG names containing '&' or 'and' before matching", () => {
    const oo = s("Orders & Observations", "2026-09-22", "11:00", ["Orders & Observations"]);
    const sp = s("Security and Privacy", "2026-09-22", "15:30", ["Security and Privacy"]);
    const sessions = [...filler, oo, sp];
    const ctx = { meeting: wgmMeeting, sessions, quarters: detectQuarterSlots(sessions, NY, "wgm") };
    const [a] = matchAnnouncements(
      [post("compound", 1790017970, "Orders & Observations Tuesday Q2 Cancelled and Security and Privacy Tuesday Q4 Cancelled")],
      ctx,
    );
    expect(a.sessionIds.sort()).toEqual([oo.id, sp.id].sort());
  });

  test("cross-clause day does not bleed into a subsequent clause that names its own day", () => {
    const monQ2 = s("Security (Sec)", "2026-09-21", "11:00", ["Sec"]);
    const monQ4 = s("Security (Sec)", "2026-09-21", "15:30", ["Sec"]);
    const tueQ4 = s("Security (Sec)", "2026-09-22", "15:30", ["Sec"]);
    const sessions = [...filler, monQ2, monQ4, tueQ4];
    const ctx = { meeting: wgmMeeting, sessions, quarters: detectQuarterSlots(sessions, NY, "wgm") };
    const [a] = matchAnnouncements(
      [post("bleed", 1790017970, "Sec Monday Q2, Q4 cancelled for Tuesday")],
      ctx,
    );
    // Q2 -> Monday, Q4 -> Tuesday (must NOT match Monday Q4!)
    expect(a.sessionIds.sort()).toEqual([monQ2.id, tueQ4.id].sort());
    expect(a.sessionIds).not.toContain(monQ4.id);

    // When the second clause has NO day of its own, it still inherits Monday.
    const [sameDay] = matchAnnouncements(
      [post("same", 1790017970, "Sec Monday Q2 and Q4 cancelled")],
      ctx,
    );
    expect(sameDay.sessionIds.sort()).toEqual([monQ2.id, monQ4.id].sort());
  });
});

describe("placing WGM announcements", () => {
  const list = matchAnnouncements(wgmPosts, wgmCtx);
  const byId = new Map(list.map((a) => [a.id, a]));

  test("phases: before, during, after the meeting dates; newest first", () => {
    expect(byId.get("kbyg1")!.phase).toBe("before");
    expect(byId.get("brr")!.phase).toBe("during");
    expect(byId.get("survey")!.phase).toBe("after");
    expect(list[0].id).toBe("survey");
    expect(byId.get("kbyg1")!.days).toEqual([]);
  });

  test("group + weekday + quarter matches sessions; joining touches both groups", () => {
    expect(byId.get("ph")!.sessionIds.sort()).toEqual([ooTueQ2.id, peWedQ1.id].sort());
    expect(byId.get("ph")!.days).toEqual(["2026-09-22", "2026-09-23"]);
    expect(byId.get("ii")!.sessionIds).toEqual([cgpWedQ4.id]);
    expect(byId.get("dev")!.sessionIds).toEqual([devWedQ4.id]);
  });

  test("a quarter named before 'Today' resolves to the post date", () => {
    // Posted Monday; the International Council session in Q3 must not match Q4.
    expect(byId.get("ic")!.days).toEqual(["2026-09-21"]);
    expect(byId.get("ic")!.sessionIds).toEqual([]);
  });

  test("removed sessions fall back to the days the post names", () => {
    expect(byId.get("brr")!.sessionIds).toEqual([]);
    expect(byId.get("brr")!.days).toEqual(["2026-09-21", "2026-09-22"]);
    expect(byId.get("sec")!.sessionIds).toEqual([]); // Sec meets Q3, not Q4
    expect(byId.get("pie")!.days).toEqual(["2026-09-24"]); // posted Wednesday about Thursday
  });

  test("group + clock time on the post date, and quoted titles", () => {
    expect(byId.get("free")!.sessionIds).toEqual([freeEd.id]);
  });

  test("day strips, session notes and series collapse", () => {
    expect(announcementsForDay(list, "2026-09-22").map((a) => a.id).sort()).toEqual(["brr", "free", "ph"]);
    expect(announcementsForDay(list, "2026-09-19")).toEqual([]);
    const bySession = announcementsBySession(list);
    expect(bySession.get(ooTueQ2.id)!.map((a) => a.id)).toEqual(["ph"]);
    const before = collapseSeries(list.filter((a) => a.phase === "before"));
    expect(before).toHaveLength(1);
    expect(before[0].latest.id).toBe("kbyg2");
    expect(before[0].earlier.map((a) => a.id)).toEqual(["kbyg1"]);
  });
});

describe("placing DevDays announcements (no quarters)", () => {
  const CHI = "America/Chicago";
  const batch = s("HAPI FHIR Batch Jobs: How They Work and What They Are", "2026-06-18", "13:30", ["Tutorial"], 5);
  const other = s("FHIR Batch Processing at Scale", "2026-06-16", "10:00", ["Community Talk"], 5);
  const opening = s("Opening Session", "2026-06-16", "08:30", ["Plenary"], 5);
  const sessions = [batch, other, opening];
  const ctx = {
    meeting: { startDate: "2026-06-15", endDate: "2026-06-18", timezone: CHI },
    sessions,
    quarters: detectQuarterSlots(sessions, CHI, "devdays"),
  };
  test("'Time change for: <title>' matches the named session", () => {
    const [a] = matchAnnouncements(
      [post("t", 1781793636, "Time change for: FHIR Batch Jobs\n\nHAPI FHIR has moved their time to 1:30 in the Minnesota Room.  The orginal\ntime was 1130am.")],
      ctx,
    );
    expect(ctx.quarters).toEqual([]);
    expect(a.kind).toBe("moved");
    expect(a.sessionIds).toEqual([batch.id]);
    expect(a.days).toEqual(["2026-06-18"]);
  });
  test("general posts stay on their day with no session", () => {
    const [a] = matchAnnouncements([post("m", 1781629871, "Massage Chairs Now Available!\n\nThe massage chair therapists are now setup.")], ctx);
    expect(a.sessionIds).toEqual([]);
    expect(a.days).toEqual(["2026-06-16"]);
  });
});
