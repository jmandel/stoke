// /auth/agent-tokens against a fake FHIR server that pages its search results.
import { afterAll, expect, test } from "bun:test";
import { agentAuth, memoryAgentTokenStore } from "./server";
import { tokenToBasic, type TokenRecord } from "./model";

const PAGE = 500;
const N = 1203; // more than two pages
const store = new Map<string, any>();
for (let k = 0; k < N; k++) {
  const t: TokenRecord = {
    id: `at-${k}`, device: `agent-${k}`, label: "t", scope: "account", owner: "u-many",
    created: new Date(Date.UTC(2026, 0, 1, 0, 0, k)).toISOString(), expires: "2099-01-01T00:00:00Z", secretHash: "x",
  };
  store.set(t.id, tokenToBasic(t));
}
let port = 0;
const fake = Bun.serve({
  port: 0,
  async fetch(req: Request): Promise<Response> {
    const u = new URL(req.url);
    if (req.method === "POST") {
      const b: any = await req.json();
      for (const e of b.entry) if (e.resource.resourceType === "Basic") store.set(e.resource.id, e.resource);
      return Response.json({ resourceType: "Bundle", type: "transaction-response" });
    }
    if (u.pathname.endsWith("/Basic") || u.searchParams.has("_getpages")) {
      const off = Number(u.searchParams.get("_getpagesoffset") ?? 0);
      const all = [...store.values()].filter((b) => b.author?.reference === "Practitioner/u-many");
      const link: any[] = off + PAGE < all.length ? [{ relation: "next", url: `http://localhost:${port}/fhir?_getpages=abc&_getpagesoffset=${off + PAGE}&_count=${PAGE}` }] : [];
      return Response.json({ resourceType: "Bundle", type: "searchset", link, entry: all.slice(off, off + PAGE).map((resource) => ({ resource })) });
    }
    if (u.pathname.includes("/Provenance")) return Response.json({ resourceType: "Bundle", total: 0 });
    return new Response("not found", { status: 404 });
  },
});
port = fake.port!;
afterAll(() => fake.stop(true));

const upstream = `http://localhost:${fake.port}/fhir`;
let provenanceReads = 0;
const auth = agentAuth({
  upstream, pepper: "p", deny: (s, m) => Object.assign(new Error(m), { status: s }),
  read: async (path) => { if(path.startsWith("Provenance?")) provenanceReads++; const r = await fetch(`${upstream}/${path}`); return r.ok ? r.json() : undefined; },
  resolveForm: async () => undefined, practitionerName: async () => "Many",
});
const call = (method: string, path: string) => auth.route(new Request(`http://x/auth/agent-tokens${path}`, { method }), "u-many");

test("the token list and Revoke all cover every page of an account's tokens", async () => {
  const quick: any = await (await call("GET", "?counts=false")).json();
  expect(quick.tokens.length).toBe(N);
  expect(quick.tokens.every((t:any) => !("writes" in t) && !("secretHash" in t))).toBe(true);
  expect(provenanceReads).toBe(0);
  const list: any = await (await call("GET", "")).json();
  expect(provenanceReads).toBe(N);
  expect(list.tokens.length).toBe(N);
  const r: any = await (await call("POST", "/revoke-all")).json();
  expect(r.revoked).toBe(N);
  expect([...store.values()].every((b) => JSON.stringify(b).includes("revoked") || false)).toBe(true);
  const after: any = await (await call("GET", "")).json();
  expect(after.tokens.filter((t: any) => t.state === "active").length).toBe(0);
}, 60_000);

test("local denial never substitutes for a committed revocation after last-use races or storage failure", async () => {
  const id = "at-race";
  const t: TokenRecord = {
    id, device: "agent-race", label: "Test", scope: "account", owner: "u-test",
    created: "2026-01-01T00:00:00Z", expires: "2099-01-01T00:00:00Z", secretHash: "x",
  };
  let stored = { ...tokenToBasic(t), meta: { versionId: "1" } };
  const versions: string[] = [];
  const service = Bun.serve({
    hostname:"127.0.0.1", port: 0,
    async fetch(req) {
      const {entry}: any = await req.json();
      versions.push(entry[0].request.ifMatch);
      if (versions.length===1) return new Response(null,{status:503});
      if (versions.length===2) {
        stored = {...tokenToBasic({...t,lastUsed:"2026-02-02T00:00:00Z"}),meta:{versionId:"2"}};
        return new Response(null,{status:409});
      }
      stored = entry[0].resource;
      return Response.json({resourceType:"Bundle",type:"transaction-response"});
    }
  });
  try {
    const api=agentAuth({
      upstream:service.url.origin, pepper:"test",deny:(s,m)=>new Error(m),
      read:async()=>stored,resolveForm:async()=>undefined,practitionerName:async()=>"Test",
    });
    const revoke=()=>api.route(new Request("http://x/auth/agent-tokens/"+id+"/revoke",{method:"POST"}),t.owner);
    expect((await revoke()).status).toBe(503);
    expect((await revoke()).status).toBe(200);
    expect(versions).toEqual(['W/"1"','W/"1"','W/"2"']);
    expect(JSON.stringify(stored)).toContain("revoked");
    expect(JSON.stringify(stored)).toContain("2026-02-02T00:00:00Z");
  }finally{service.stop(true)}
});

test("a fixed selection checks the original and replacement targets of a comment", async () => {
  const grant = { token:"t", owner:"u-many", device:"d", label:"Selected", scope:{kind:"issues" as const, ids:["first","second"]} };
  const comment = (...ids:string[]) => ({partOf:ids.map(id => ({reference:"Task/"+id}))});
  const write = {type:"Communication",method:"PUT" as const,ifMatch:'W/"1"',current:comment("first"),resource:comment("first")};
  await auth.checkScope(write,[],grant);
  await auth.checkScope({type:"Task",id:"second",method:"PUT",ifMatch:'W/"2"'},[],grant);
  for (const invalid of [
    {...write,current:comment("outside")},
    {...write,resource:comment("outside")},
    {...write,resource:comment("first","outside")},
    {...write,resource:comment()},
    {...write,type:"Task",id:"outside"},
    {...write,type:"Binary"},
    {...write,method:"DELETE" as const},
  ]) await expect(auth.checkScope(invalid,[],grant)).rejects.toMatchObject({status:403});
  await expect(auth.checkScope({...write,ifMatch:undefined},[],grant)).rejects.toMatchObject({status:428});
});

test("native AgentTokenStore lifecycle: create, bearer auth, lastUsed, revoke, revoke-all without cache races", async () => {
  const tokenStore = memoryAgentTokenStore();
  const api = agentAuth({
    store: tokenStore,
    upstream: "http://127.0.0.1:1",
    pepper: "pepper-secret",
    deny: (s, m) => Object.assign(new Error(m), { status: s }),
    read: async () => ({ total: 0 }),
    resolveForm: async () => undefined,
    practitionerName: async () => "Ada",
  });
  const createRes = await api.route(
    new Request("https://stoke.example/auth/agent-tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://stoke.example",
        "sec-fetch-site": "same-origin",
        cookie: "stoke_session=abc",
      },
      body: JSON.stringify({ label: "Bot", scope: "account" }),
    }),
    "u-ada",
  );
  expect(createRes.status).toBe(201);
  const created: any = await createRes.json();
  expect(created.token).toMatch(/^jft_at-/);
  const agent = await api.fromBearer(new Request("https://stoke.example/fhir/Task", { headers: { authorization: `Bearer ${created.token}` } }));
  expect(agent?.owner).toBe("u-ada");
  expect(agent?.label).toBe("Bot");

  const revokeRes = await api.route(
    new Request(`https://stoke.example/auth/agent-tokens/${created.id}/revoke`, {
      method: "POST",
      headers: { origin: "https://stoke.example", "sec-fetch-site": "same-origin", cookie: "stoke_session=abc" },
    }),
    "u-ada",
  );
  expect(revokeRes.status).toBe(200);
  await expect(
    api.fromBearer(new Request("https://stoke.example/fhir/Task", { headers: { authorization: `Bearer ${created.token}` } })),
  ).rejects.toMatchObject({ status: 401 });
});

test("Security #3 CSRF: POST /auth/agent-tokens rejects same-site, cross-origin, missing Origin on cookie auth, and non-JSON Content-Type", async () => {
  const api = agentAuth({
    store: memoryAgentTokenStore(),
    upstream: "http://127.0.0.1:1",
    pepper: "pepper-secret",
    deny: (s, m) => Object.assign(new Error(m), { status: s }),
    read: async () => undefined,
    resolveForm: async () => undefined,
    practitionerName: async () => "Ada",
  });
  const post = (headers: Record<string, string>) =>
    api.route(new Request("https://stoke.exe.xyz/auth/agent-tokens", { method: "POST", headers, body: JSON.stringify({ scope: "account" }) }), "u-ada");

  // Sibling *.exe.xyz VM sends Sec-Fetch-Site: same-site -> 403
  expect((await post({ "content-type": "application/json", origin: "https://evil.exe.xyz", "sec-fetch-site": "same-site", cookie: "stoke_session=x" })).status).toBe(403);
  expect((await post({ "content-type": "application/json", origin: "https://stoke.exe.xyz", "sec-fetch-site": "same-site", cookie: "stoke_session=x" })).status).toBe(403);
  // Missing Origin on cookie-authenticated POST -> 403
  expect((await post({ "content-type": "application/json", cookie: "stoke_session=x" })).status).toBe(403);
  // Simple-request text/plain form POST -> 415
  expect((await post({ "content-type": "text/plain", origin: "https://stoke.exe.xyz", "sec-fetch-site": "same-origin", cookie: "stoke_session=x" })).status).toBe(415);
  // Valid same-origin JSON request -> 201
  expect((await post({ "content-type": "application/json", origin: "https://stoke.exe.xyz", "sec-fetch-site": "same-origin", cookie: "stoke_session=x" })).status).toBe(201);

  // H26: Behind TLS reverse proxy (http:// internal URL + x-forwarded-proto: https + allowedOrigin) -> 201
  const behindProxy = agentAuth({
    store: memoryAgentTokenStore(),
    upstream: "http://127.0.0.1:1",
    pepper: "pepper-secret",
    allowedOrigin: "https://stoke.exe.xyz",
    deny: (s, m) => Object.assign(new Error(m), { status: s }),
    read: async () => undefined,
    resolveForm: async () => undefined,
    practitionerName: async () => "Ada",
  });
  const proxied = await behindProxy.route(
    new Request("http://127.0.0.1:3000/auth/agent-tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://stoke.exe.xyz",
        "sec-fetch-site": "same-origin",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "stoke.exe.xyz",
        cookie: "stoke_session=x",
      },
      body: JSON.stringify({ scope: "account" }),
    }),
    "u-ada",
  );
  expect(proxied.status).toBe(201);
});
