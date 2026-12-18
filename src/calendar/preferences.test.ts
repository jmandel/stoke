import { test, expect } from "bun:test";
import {
  accountPreferences,
  decodePreferences,
  encodePreferences,
  personal,
  resolveToken,
  updatePreferences,
} from "./preferences";
import { matches } from "./filter";
import { ical } from "./ical";
import type { Call, Preference } from "./types";

const call: Call = {
  id: "example",
  title: "A meeting",
  start: "2030-03-04T16:00:00Z",
  minutes: 45,
  version: "3",
  owner: "1",
  ownerName: "Example host",
  series: "example",
  audience: "public",
  cancelled: false,
};
test("My calendar combines independent choices and respects host filters", () => {
  const p = decodePreferences("me", null, "secret");
  const edit = (op: Preference) => updatePreferences("me", p, op, [call], []);
  expect(matches(call, { mine: true }, p)).toBe(false);
  edit({ action: "add", kind: "date", id: call.id, version: "" });
  edit({ action: "add", kind: "series", id: call.id, version: "" });
  edit({ action: "remove", kind: "date", id: call.id, version: "" });
  expect(
    matches(call, { mine: true, owners: ["1"], q: "meeting host" }, p)
  ).toBe(true);
  expect(matches(call, { mine: true, owners: ["2"] }, p)).toBe(false);
  expect(() =>
    edit({ action: "remove", kind: "series", id: call.id, version: "2" })
  ).toThrow(/changed/);
});
test("preferences are bound to their owner, tokens rotate and revoke", () => {
  const p = decodePreferences("me", null, "secret");
  const edit = (op: Preference) => updatePreferences("me", p, op, [], []);
  edit({
    version: "",
    action: "save",
    name: "Personal agenda",
    filter: { mine: true },
  });
  const id = p.views[0].id;
  const first = edit({ version: "", action: "issue", id })!;
  const token = edit({ version: "", action: "issue", id })!;
  expect(resolveToken(p, first)).toBeUndefined();
  expect(personal(p)).not.toHaveProperty("tokens");
  expect(JSON.stringify(p)).not.toContain(token);
  const resource = {
    ...encodePreferences("me", p),
    meta: { versionId: "1" },
  };
  // Plain JSON stored in user:<id> RLS scope (no SESSION_SECRET encryption).
  expect(JSON.stringify(resource)).toContain("Personal agenda");
  expect(JSON.stringify(resource)).not.toContain(token);
  expect(() => decodePreferences("other", resource)).toThrow();
  expect(
    resolveToken(decodePreferences("me", resource), token)?.id
  ).toBe(id);
  edit({ version: "", action: "revoke", id });
  expect(resolveToken(p, token)).toBeUndefined();
});
test("iCalendar preserves UTF-8, escapes injected properties and omits restricted calls", () => {
  const title = "🔥".repeat(50) + "\r\nATTENDEE:example";
  const text = ical(
    [
      { ...call, title, cancelled: true },
      { ...call, id: "hidden", audience: "chairs" },
    ],
    "https://example.org",
    "One"
  );
  expect(text).not.toContain("hidden");
  expect(text).not.toContain("\r\nATTENDEE");
  expect(text).toContain("STATUS:CANCELLED");
  expect(text).toContain("DTEND:20300304T164500Z");
  expect(text.replaceAll("\r\n ", "")).toContain("🔥".repeat(50));
  expect(text.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(
    true
  );
});
test("a personal feed tracks space changes without reconnecting or losing individual choices", () => {
  const p = decodePreferences("me", null, "secret");
  const hosts = [
    { id: "1", name: "A", space: "TEST" },
    { id: "2", name: "B", space: "TEST" },
    { id: "3", name: "C" },
  ];
  const edit = (op: Preference) =>
    updatePreferences("me", p, op, [call], hosts);
  const token = edit({
    version: "",
    action: "save",
    issue: true,
    name: "Mine",
    filter: { mine: true },
  })!;
  const included = () => matches(call, resolveToken(p, token)!.filter, p);
  expect(included()).toBe(false);
  edit({ version: "", action: "add", kind: "space", id: "TEST" });
  expect(p.owners).toEqual(["1", "2"]);
  expect(included()).toBe(true);
  edit({ version: "", action: "add", kind: "date", id: call.id });
  edit({ version: "", action: "remove", kind: "space", id: "TEST" });
  expect(p.owners).toEqual([]);
  expect(included()).toBe(true);
  edit({ version: "", action: "remove", kind: "date", id: call.id });
  expect(included()).toBe(false);
});

test("templates cannot become events or selected dates, even in an unfiltered feed", () => {
  const template = {
    ...call,
    isTemplate: true,
    series: undefined,
    id: "hl7-series-5",
  };
  const state = decodePreferences("me", null, "secret");
  expect(matches(template, {}, state)).toBe(false);
  expect(ical([template, call], "https://example.org", "All")).not.toContain(
    "hl7-series-5"
  );
  expect(() =>
    updatePreferences(
      "me",
      state,
      { version: "", action: "add", kind: "date", id: template.id },
      [template],
      []
    )
  ).toThrow();
  state.dates = ["hl7-call-5"];
  state.series = ["hl7-call-5"];
  const restored = decodePreferences(
    "me",
    { ...encodePreferences("me", state, "secret"), meta: { versionId: "2" } },
    "secret"
  );
  expect(restored.series).toEqual(["hl7-series-5"]);
  expect(restored.dates).toEqual(["hl7-call-5"]);
});

test("accountPreferences denies agent tokens (including account-scoped) to match restrictAgentAccess", () => {
  expect(accountPreferences({ practitioner: "alice" })).toBe(true);
  expect(accountPreferences({})).toBe(false);
  expect(accountPreferences({ practitioner: "alice", agent: { scope: { kind: "account" } } })).toBe(false);
  expect(accountPreferences({ practitioner: "alice", agent: { scope: { kind: "space", id: "cf-oo" } } })).toBe(false);
  expect(accountPreferences({ practitioner: "alice", agent: { scope: { kind: "issue", id: "FHIR-1" } } })).toBe(false);
});
