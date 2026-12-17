// Invoked by engine-capacity.ts on its own loopback server. Pairs a first
// fetch and a revalidation for the same identity and space. No shared ETags.
import assert from "node:assert/strict";

export async function outlineCheck(origin: string, actor: (i: number) => string, baseline: boolean) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const spaces = ["cf-fmg", "cf-fhiri", "cf-fhir", "cf-oo"];
  const expected = new Map<string,string>();
  for (let i = 0; i < 100; i++) {
    const space = spaces[i % spaces.length];
    let tag = "";
    for (const phase of ["first", "revisit"]) {
      const start = performance.now();
      const res = await fetch(origin + "/fhir/Group/" + space + "/$outline", {
        headers: {
          "x-stoke-acting-as": actor(i), "accept-encoding":"gzip",
          ...(tag ? {"if-none-match":tag} : {}),
        },
        decompress: false, redirect: "error", signal: AbortSignal.timeout(10000),
      });
      const body = await res.bytes();
      const entry = {space, phase, i, encodedBytes:body.length, status:res.status};
      if (phase === "revisit" && !baseline) {
        assert.equal(res.status, 304);
        assert.equal(body.length, 0);
        assert.equal(res.headers.get("etag"), tag);
        console.log(JSON.stringify({...entry, ms:performance.now()-start}));
        continue;
      }
      assert.equal(res.status,200);
      assert.equal(res.headers.get("content-encoding"), "gzip");
      tag = res.headers.get("etag") ?? "";
      if (!baseline) assert(tag);
      const decoded = Bun.gunzipSync(body);
      const rows = JSON.parse(new TextDecoder().decode(decoded));
      const ms = performance.now() - start;
      assert(rows.length > 0 && rows.every((row:{id:string}) => /^(template-)?cf-/.test(row.id)));
      assert.equal(new Set(rows.map((r:{id:string})=>r.id)).size,rows.length);
      const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(rows.sort(
        (a:{id:string}, b:{id:string}) => a.id.localeCompare(b.id)
      ))).digest("hex");
      if (!expected.has(space)) expected.set(space,digest);
      assert.equal(digest,expected.get(space));
      console.log(JSON.stringify({...entry, ms, pages:rows.length, decodedBytes:decoded.length, digest}));
    }
  }
}
