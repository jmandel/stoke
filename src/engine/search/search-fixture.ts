// A fresh, independently seeded database for each PostgreSQL search suite.
import { SQL } from "bun";
import { afterAll, beforeAll, expect } from "bun:test";
import { Engine, initialize, type Access } from "../store";

export const base = "http://localhost/fhir";

export function filterQuery(expr: string, extra = "_sort=_id") {
  return `_filter=${encodeURIComponent(expr)}&${extra}`;
}

export function idsOf(bundle: any): string[] {
  return (bundle.entry ?? [])
    .filter((e: any) => e.search?.mode === "match")
    .map((e: any) => e.resource.id);
}

export function searchFixture(now?: () => Date) {
  const name = "search_" + crypto.randomUUID().replaceAll("-", "");
  let db: SQL, engine: Engine;
  let created = false;
  beforeAll(async () => {
    const url = new URL(process.env.ENGINE_TEST_DB!);
    const admin = new SQL(url.href);
    try {
      await admin.unsafe("create database " + name);
      created = true;
    } finally {
      await admin.close();
    }
    url.pathname = "/" + name;
    db = new SQL(url.href);
    await initialize(db);
    engine = new Engine(db, base, undefined, "indexed", "packed", now);
  });
  afterAll(async () => {
    await db?.close();
    if (!created) return;
    const admin = new SQL(process.env.ENGINE_TEST_DB!);
    try {
      await admin.unsafe("drop database " + name + " with (force)");
    } finally {
      await admin.close();
    }
  });

  return { get db() { return db; }, get engine() { return engine; }, ...searchClient(() => engine) };
}

export function searchClient(getEngine: () => Engine) {
  async function req(grant: Access, method: "GET" | "POST", type: string, query: string, prefer?: string) {
    const headers = new Headers();
    if (prefer !== undefined) headers.set("prefer", prefer);
    if (method === "POST") headers.set("content-type", "application/x-www-form-urlencoded");
    const request = method === "GET"
      ? new Request(`${base}/${type}${query ? "?" + query : ""}`, { headers })
      : new Request(`${base}/${type}/_search`, { method, headers, body: query });
    const res = await getEngine().handle(request, grant);
    return { status: res.status, headers: res.headers, body: await res.json() as any };
  }

  async function matchIds(grant: Access, type: string, query: string, method: "GET" | "POST" = "GET") {
    const { status, body } = await req(grant, method, type, query);
    expect(status, `${method} ${type}?${query}`).toBe(200);
    return idsOf(body);
  }

  return { req, matchIds };
}
