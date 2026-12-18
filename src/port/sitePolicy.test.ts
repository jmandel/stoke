import { expect, test } from "bun:test";
import {
  CONTACT_FIELD_RE,
  PRIVATE_LINK_RE,
  assertNoPublicLeak,
  contactPolicy,
  formsPolicy,
  isValidSiteOrigin,
  publicContext,
  publicText,
  resolveIngestionPaths,
  scrub,
  siteSettings,
  stripVirtualMeetingLinks,
  whovaPolicy,
} from "./sitePolicy";

test("siteSettings validates stoke and woodear policies including Whova", () => {
  const stoke = siteSettings("stoke");
  expect(stoke.audience).toBe("public");
  expect(stoke.directoryContacts).toEqual({ email: "redact", phone: "redact" });
  expect(stoke.forms).toEqual({ answers: "displayed", redact: "public-archive" });
  expect(stoke.whova).toEqual({
    slides: "include",
    slideBlobsMaxMeetings: 2,
    videos: "include",
    floormaps: "include",
    exhibitors: "include",
    virtualMeetingLinks: "strip",
    descriptionSecrets: "strip",
    attendeeRosters: "exclude",
    communications: "exclude",
    photos: "exclude",
    polls: "exclude",
  });

  const woodear = siteSettings("woodear");
  expect(woodear.audience).toBe("tailnet");
  expect(woodear.directoryContacts).toEqual({ email: "include", phone: "include" });
  expect(woodear.forms).toEqual({ answers: "readable", redact: "none" });
  expect(woodear.whova).toEqual({
    slides: "include",
    slideBlobsMaxMeetings: 2,
    videos: "include",
    floormaps: "include",
    exhibitors: "include",
    virtualMeetingLinks: "include",
    descriptionSecrets: "include",
    attendeeRosters: "include",
    communications: "include",
    photos: "include",
    polls: "include",
  });

  expect(() => siteSettings("unknown")).toThrow();
  expect(() => formsPolicy("unknown")).toThrow();
  expect(() => whovaPolicy("unknown")).toThrow();
});

test("contactPolicy fails closed on public sites", () => {
  expect(contactPolicy("public", { email: "redact", phone: "redact" })).toEqual({
    email: "redact",
    phone: "redact",
  });
  expect(() => contactPolicy("public", { email: "include", phone: "redact" })).toThrow();
  expect(() => contactPolicy("public", { email: "redact", phone: "include" })).toThrow();
  expect(() => contactPolicy("tailnet", { email: "include" })).toThrow();
});

test("redaction helpers scrub secrets, emails, phones, and virtual meeting links", () => {
  expect(publicText("https://example.org/join?pwd=secret123")).toBe("https://example.org/join?pwd=REDACTED");
  expect(publicText("Passcode: 987654")).toBe("Passcode: REDACTED");
  expect(publicContext("Hi @user mailto:a@example.org")).toBe("Hi @user REDACTED");
  expect(scrub("Email jane@example.org or call +1 (555) 123-4567 at https://zoom.us/j/123")).toBe(
    "Email REDACTED or call REDACTED at REDACTED",
  );
  expect(stripVirtualMeetingLinks("Join https://zoom.us/j/999 or read https://hl7.org/fhir")).toBe(
    "Join REDACTED or read https://hl7.org/fhir",
  );
  expect(
    stripVirtualMeetingLinks(
      "[https://dod.teams.microsoft.us/meet/993922569206?p=zyuwB5Ar0JdjCxT3gE](https://dod.teams.microsoft.us/meet/993922569206?p=zyuwB5Ar0JdjCxT3gE)",
    ),
  ).toBe("[REDACTED](REDACTED)");
  for (const url of [
    "https://dod.teams.microsoft.us/meet/123?p=secret",
    "https://teams.live.com/meet/abc",
    "https://hl7.zoomgov.com/j/456",
    "https://company.webex.eu/meet/room",
    "https://register.gotowebinar.com/register/789",
    "https://chime.aws/12345",
    "https://bluejeans.com/999",
    "//zoom.us/j/123456?pwd=abc",
    "//hl7-org.zoom.us/j/654321",
    "zoom.us/j/987654",
    "hl7-org.zoom.us/j/111222?pwd=xyz",
    "meet.google.com/abc-defg-hij",
  ]) {
    expect(stripVirtualMeetingLinks(`Join ${url}`)).toBe("Join REDACTED");
    expect(scrub(`Join ${url}`)).toBe("Join REDACTED");
  }
  expect(PRIVATE_LINK_RE.test("tel:+15551234567")).toBe(true);
  expect(PRIVATE_LINK_RE.test("TEL:555-1234")).toBe(true);
  expect(PRIVATE_LINK_RE.test("mailto:test")).toBe(true);
  expect(scrub("Call tel:+15551234567 now")).toBe("Call REDACTED now");
  expect(CONTACT_FIELD_RE.test("addionalvoterecipients")).toBe(true);
  expect(CONTACT_FIELD_RE.test("additionalvoterecipients")).toBe(true);

  expect(isValidSiteOrigin("public", "https://stoke.exe.xyz")).toBe(true);
  expect(isValidSiteOrigin("public", "https://stoke.hl7.org")).toBe(true);
  expect(isValidSiteOrigin("public", "http://stoke.hl7.org")).toBe(false);
  expect(isValidSiteOrigin("public", "https://woodear.angler-snares.ts.net:8798")).toBe(false);
  expect(isValidSiteOrigin("public", "https://localhost")).toBe(false);
  expect(isValidSiteOrigin("public", "https://127.0.0.1")).toBe(false);
  expect(isValidSiteOrigin("public", "https://stoke.hl7.org/path")).toBe(false);
  expect(isValidSiteOrigin("tailnet", "https://woodear.angler-snares.ts.net:8798")).toBe(true);
  expect(isValidSiteOrigin("tailnet", "https://stoke.exe.xyz")).toBe(false);

  expect(() => assertNoPublicLeak({ contact: "x" })).toThrow();
  expect(() => assertNoPublicLeak({ email: "a@b.org" })).toThrow();
  expect(() => assertNoPublicLeak({ phone: "555-1234" })).toThrow();
  expect(() => assertNoPublicLeak({ note: "Join zoom.us/j/123" })).toThrow();
  expect(() => assertNoPublicLeak({ note: "Passcode: 999999" })).toThrow();
  expect(() => assertNoPublicLeak({ note: "https://example.org/?pwd=secret" })).toThrow();
  expect(() => assertNoPublicLeak({ note: "has\u0000nul" })).toThrow();
  expect(() => assertNoPublicLeak({ note: "safe text" })).not.toThrow();
});

test("resolveIngestionPaths exposes whova export and overlay paths", () => {
  const paths = resolveIngestionPaths();
  expect(paths.exports.whova).toEndWith("/whova/whova.db");
  expect(paths.overlays.whova).toEndWith("/reconciliation/whova");
});
