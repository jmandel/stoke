// bun test src/live/server/publicAddress.test.ts
import { expect, test } from "bun:test";
import { isPrivateAddress, privateHostRefusal } from "./publicAddress";

test("addresses inside are not public, however they are spelled", () => {
  for (const ip of [
    "127.0.0.1", "127.1.2.3", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.255.254",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::127.0.0.1", "64:ff9b::7f00:1", "fd00::1", "fc12::1", "fe80::1%eth0", "ff02::1",
    "64:ff9b:1::1", "64:ff9b:1::7f00:1", "100::1", "fec0::1", "feff::1", "2002::1", "2002:7f00:1::", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "not-an-address", "1.2.3", "::ffff:999.0.0.1",
  ]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
});

test("public addresses are", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
});

test("a name is judged by every address it resolves to", async () => {
  const dns = (m: Record<string, string[]>) => async (h: string) => { if (!m[h]) throw new Error("ENOTFOUND"); return m[h].map((address) => ({ address, family: address.includes(":") ? 6 : 4 })); };
  const r = dns({ "hooks.example": ["93.184.215.14"], "localtest.me": ["127.0.0.1"], "mixed.example": ["93.184.215.14", "::1"] });
  expect(await privateHostRefusal("hooks.example", r)).toBeUndefined();
  expect(await privateHostRefusal("localtest.me", r)).toContain("127.0.0.1");
  expect(await privateHostRefusal("mixed.example", r)).toContain("::1");
  expect(await privateHostRefusal("nowhere.example", r)).toContain("does not resolve");
  expect(await privateHostRefusal("[::ffff:7f00:1]", r)).toContain("not a public address");
});
