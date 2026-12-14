import { test, expect } from "bun:test";
import { eventLinks } from "./eventLinks";
import type { Call } from "../../src/calendar/types";
const call: Call = {
  id: "call-1",
  version: "1",
  owner: "1",
  ownerName: "Group",
  title: "C++ & FHIR #1 / 日本",
  start: "2026-03-08T01:45:00-05:00",
  minutes: 60,
  cancelled: false,
  audience: "public",
  notes: "omit this",
  join: "https://example.org/private",
};
const base = "https://example.org";
test("event links preserve instants across DST and encode titles and a canonical call link", () => {
  const [google, ...outlook] = eventLinks(call, base).map(
    (x) => new URL(x.href)
  );
  expect(google.searchParams.get("dates")).toBe(
    "20260308T064500Z/20260308T074500Z"
  );
  expect(google.searchParams.get("text")).toBe(call.title);
  expect(outlook.map((x) => x.hostname)).toEqual([
    "outlook.office.com",
    "outlook.live.com",
  ]);
  for (const link of outlook) {
    expect(link.searchParams.get("subject")).toBe(call.title);
    expect(link.searchParams.get("startdt")).toBe("2026-03-08T06:45:00Z");
    expect(link.searchParams.get("enddt")).toBe("2026-03-08T07:45:00Z");
  }
  for (const link of [google, ...outlook]) {
    expect(
      link.searchParams.get("details") || link.searchParams.get("body")
    ).toBe("Group\nhttps://example.org/calendar?call=call-1");
  }
});
test("no third-party compose links for cancelled, restricted or untimed events", () => {
  for (const patch of [
    { cancelled: true },
    { audience: "chairs" as const },
    { minutes: 0 },
  ])
    expect(eventLinks({ ...call, ...patch }, base)).toEqual([]);
});

test("invitation URL survives nesting in calendar links and iCal folding", async () => {
  const {ical}=await import("../../src/calendar/ical");
  const {approvedLinks}=await import("../../scripts/calendar-links");
  const url="https://us02web.zoom.us/j/12345678901?pwd=TaLk%2B9_AbC.DEf0123456789xYZ";
  const source={id:1,group_id:2,start_et:"2030-03-10T12:00"};
  const join=approvedLinks([source],new Set([1]),[{id:1,owner:"2",start:source.start_et,join:url}]).get(1)?.join;
  expect(join).toBe(url);
  for(const l of eventLinks({...call,join},base)){
    expect(new URL(l.href).searchParams.get("location")).toBe(url);
    expect(l.href).not.toContain("omit");
  }
  const output=ical([{...call,join}],base,"Events").replaceAll("\r\n ","");
  expect(output).toContain("LOCATION:"+url+"\r\n");
  expect(ical([{...call,join,cancelled:true}],base,"Events")).not.toContain("pwd");
});
