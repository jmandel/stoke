// Is a rest-hook endpoint's host a public internet address? The host is resolved and every
// address it resolves to is checked, so names that point inside (localtest.me -> 127.0.0.1) and
// address spellings a name check misses ([::ffff:127.0.0.1], [::]) are refused too.
// `resolvePublicAddress` returns the exact validated IP + family so outbound connections can pin
// the resolved address and eliminate DNS rebinding TOCTOU.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const V4_PRIVATE: [number, number][] = [
  [0x00000000, 8], // 0.0.0.0/8 "this" network
  [0x0a000000, 8], // 10.0.0.0/8 RFC 1918
  [0x64400000, 10], // 100.64.0.0/10 CGNAT / Tailscale
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local & cloud metadata
  [0xac100000, 12], // 172.16.0.0/12 RFC 1918
  [0xc0000000, 24], // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
  [0xc0586300, 24], // 192.88.99.0/24 6to4 relay anycast (RFC 7526)
  [0xc0a80000, 16], // 192.168.0.0/16 RFC 1918
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 3], // 224.0.0.0/3 multicast & reserved (incl. 240.0.0.0/4 & 255.255.255.255)
];
function v4(ip: string): number | undefined {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0
    : undefined;
}
const v4Private = (n: number) => V4_PRIVATE.some(([net, bits]) => (n >>> (32 - bits)) === (net >>> (32 - bits)));

/** The eight 16-bit groups of an IPv6 address (with an embedded dotted IPv4 tail), or undefined. */
function v6(ip: string): number[] | undefined {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const n = v4(tail[1]);
    if (n == null) return;
    s = s.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, rest] = s.split("::");
  if (s.split("::").length > 2) return;
  const a = head ? head.split(":") : [];
  const b = rest != null && rest !== "" ? rest.split(":") : [];
  const fill = rest != null ? 8 - a.length - b.length : 0;
  if (rest != null && fill < 0) return;
  const g = [...a, ...Array(Math.max(0, fill)).fill("0"), ...b].map((x) => parseInt(x, 16));
  return g.length === 8 && g.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? g : undefined;
}

export function isLoopbackAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = v4(ip);
    return n != null && (n >>> 24) === 127;
  }
  if (kind !== 6) return false;
  const g = v6(ip);
  if (!g) return false;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const n = ((g[6] << 16) | g[7]) >>> 0;
    return (n >>> 24) === 127;
  }
  return false;
}

/** Loopback, private, link-local, shared (CGNAT), multicast, reserved, or not an address: not public. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = v4(ip);
    return n == null || v4Private(n);
  }
  if (kind !== 6) return true;
  const g = v6(ip);
  if (!g) return true;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  // IPv4 embedded in IPv6: mapped (::ffff:a.b.c.d), SIIT (::ffff:0:a.b.c.d), compatible (::a.b.c.d), well-known NAT64 (64:ff9b::a.b.c.d).
  const embedded =
    (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) ||
    (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) ||
    (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0));
  if (embedded) return v4Private(((g[6] << 16) | g[7]) >>> 0);
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true; // 64:ff9b:1::/48 local-use NAT64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard-only
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2002) return true; // 2002::/16 6to4 (deprecated / IPv4-embedding SSRF vector)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // 2001::/32 Teredo
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0x0000) return true; // 2001:2::/48 benchmarking
  return false;
}

export type ResolvedPublicAddress =
  | { address: string; family: 4 | 6; refused?: undefined }
  | { refused: string; address?: undefined; family?: undefined };

/**
 * Resolve `host` and validate every returned address. Returns one pinned `{ address, family }`
 * suitable for pinning on the outbound socket (eliminating DNS rebinding TOCTOU), or `{ refused }`.
 * Loopback addresses are rejected unless `allowLoopback` is explicitly true (test flag only).
 */
export async function resolvePublicAddress(
  host: string,
  opts?: {
    allowLoopback?: boolean;
    resolve?: (h: string) => Promise<{ address: string; family?: number }[]>;
  },
): Promise<ResolvedPublicAddress> {
  const h = host.replace(/^\[|\]$/g, "");
  const resolve = opts?.resolve ?? ((x: string) => lookup(x, { all: true, verbatim: true }));
  const allowLoopback = opts?.allowLoopback === true;
  let addrs: { address: string; family: 4 | 6 }[];
  const literalKind = isIP(h);
  if (literalKind === 4 || literalKind === 6) {
    addrs = [{ address: h, family: literalKind }];
  } else {
    try {
      const raw = await resolve(h);
      addrs = raw
        .map((a) => {
          const fam = isIP(a.address);
          return fam === 4 || fam === 6 ? { address: a.address, family: fam as 4 | 6 } : undefined;
        })
        .filter((x): x is { address: string; family: 4 | 6 } => Boolean(x));
    } catch {
      return { refused: `${host} does not resolve` };
    }
    if (!addrs.length) return { refused: `${host} does not resolve` };
  }
  const bad = addrs.find((a) => isPrivateAddress(a.address) && !(allowLoopback && isLoopbackAddress(a.address)));
  if (bad) return { refused: `${host} is not a public address (${bad.address})` };
  return { address: addrs[0].address, family: addrs[0].family };
}

/** Why `host` is not a public address (it, or one of the addresses it resolves to), or undefined. */
export async function privateHostRefusal(
  host: string,
  resolve?: (h: string) => Promise<{ address: string; family?: number }[]>,
  allowLoopback = false,
): Promise<string | undefined> {
  const res = await resolvePublicAddress(host, { resolve, allowLoopback });
  return res.refused;
}
