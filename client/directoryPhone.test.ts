import { test, expect } from "bun:test";
import { directoryPhone } from "./directoryPhone";

test("North American numbers keep one calling code", () => {
  for (const input of [
    "USA +1 +12025550100",
    "USA +1 12025550100",
    "USA +1 2025550100",
    "+1 (202) 555-0100",
  ]) {
    expect(directoryPhone(input)).toEqual({
      label: "+1 202 555 0100",
      href: "tel:+12025550100",
    });
  }
});
test("extensions and international prefixes remain dialable", () => {
  expect(directoryPhone("CAN +1 6135550101x5")).toEqual({
    label: "+1 613 555 0101 ext. 5",
    href: "tel:+16135550101;ext=5",
  });
  expect(directoryPhone("ITA +39 0612345678")).toEqual({
    label: "+39 0612345678",
    href: "tel:+390612345678",
  });
  expect(directoryPhone("AUS +61 +61491570006").href).toBe("tel:+61491570006");
});
test("unclear numbers are display only", () => {
  for (const input of [
    "USA +1 000",
    "GBR +44 unknown",
    "USA +1 2025550100 / 2025550101",
  ])
    expect(directoryPhone(input).href).toBeUndefined();
});
