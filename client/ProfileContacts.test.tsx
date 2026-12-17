import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { ListingContacts, ProfileContacts } from "./ProfileContacts";

const listing = { kind: "Person", name: "Alice", id: "1", org: "Clinic", affiliate: "HL7" };
const profile = (email?: string, phone?: string) => render(<ProfileContacts points={[
  { system: "email", value: email },
  { system: "phone", value: phone },
  { system: "url", value: "https://example.org" },
]} />);
const directory = (compact: boolean, email?: string, phone?: string) => render(
  <ListingContacts listings={[{ ...listing, email, phone }]} compact={compact} />
);

test("profile, compact directory and inline office render only supplied contact fields", () => {
  for (const view of [profile, directory.bind(null, true), directory.bind(null, false)]) {
    expect(view()).toBe("");
    expect(view("  ", "")).toBe("");
    for (const [email, phone] of [["REDACTED", ""], ["", "REDACTED"], ["REDACTED", "REDACTED"]]) {
      const html = view(email, phone);
      expect(html.includes('aria-label="Email"')).toBe(!!email);
      expect(html.includes('aria-label="Phone"')).toBe(!!phone);
      expect(html.match(/>REDACTED</g)).toHaveLength(Number(!!email) + Number(!!phone));
      expect(html).not.toMatch(/<a\b|href=|<button\b|mailto:|tel:/);
    }
  }
});

test("compact details deduplicate repeated listings and distinguish office and person", () => {
  const row = { ...listing, email: " REDACTED " };
  const person = render(<ListingContacts compact listings={[row, row]} />);
  expect(person).toContain('<details class="md-contact"><summary aria-label="Contact Alice">Contact');
  expect(person.match(/>REDACTED</g)).toHaveLength(1);
  const office = render(<ListingContacts compact listings={[{ ...row, kind: "Organization", name: "" }]} />);
  expect(office).toContain('<summary aria-label="Contact Clinic">Office');
});

test("a real email or phone retains its link alongside a redacted field", () => {
  for (const view of [profile, directory.bind(null, true), directory.bind(null, false)]) {
    const mail = view("redacted+desk@example.org", "REDACTED");
    expect(mail).toContain('href="mailto:redacted%2Bdesk@example.org"');
    expect(mail).not.toContain("tel:");
    const phone = view("REDACTED", "+1 202 555 0101");
    expect(phone).toContain('href="tel:+12025550101"');
    expect(phone).not.toContain("mailto:");
  }
});
