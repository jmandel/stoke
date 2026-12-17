import type { SQL } from "bun";
import { test, expect } from "bun:test";
import { refreshHub, scopeTag } from "./refresh";

test("mixed SSE coalesces tabs and rechecks private scope before invalidation", async () => {
  let change!: (tag: string) => void;
  const db = {
    listen: async (_: string, cb: typeof change) => {
      change = cb;
    },
  } as unknown as SQL;
  const watch = await refreshHub(db, "fixture");
  let allowed = true,
    checks = 0;
  const check = async () => {
    checks++;
    return {
      actor: "a",
      scopes: allowed ? ["public", "committee"] : ["public"],
      epoch: "demo",
    };
  };
  const a: string[] = [],
    tab: string[] = [],
    b: string[] = [];
  const collect = (events: string[]) => (event: string, data: object) => events.push(event + JSON.stringify(data));
  const stop = watch("a", check, collect(a));
  const other = watch("a", check, collect(tab));
  const guest = watch("b", async () => ({ actor: "b", scopes: ["public"], epoch: "demo" }), collect(b));
  await Bun.sleep(0);
  expect(a).toEqual(tab);
  expect(a[0]).toMatch(/^access\{"stamp":"[a-f0-9]{64}"\}$/);
  expect(b).toHaveLength(1);
  checks = 0;
  change(scopeTag("committee"));
  await Bun.sleep(0);
  expect(checks).toBe(1);
  expect(a[1]).toBe("gap{}");
  expect(tab).toEqual(a);
  expect(b).toHaveLength(1);
  stop();
  allowed = false;
  change(scopeTag("authority"));
  await Bun.sleep(0);
  expect(tab[2]).toStartWith("access");
  expect(tab[2]).not.toBe(tab[0]);
  change(scopeTag("committee"));
  await Bun.sleep(0);
  expect(tab).toHaveLength(3);
  expect(a).toHaveLength(2);
  expect(b).toHaveLength(1);
  other();
  guest();
});

test("new private answers refresh data without replacing an editor, manager revocation replaces access", async () => {
  let change!: (tag: string) => void;
  const db = {
    listen: async (_: string, cb: typeof change) => {
      change = cb;
    },
  } as unknown as SQL;
  const watch = await refreshHub(db, "fixture");
  let scopes: string[] = [];
  let manager = true;
  const events: string[] = [];
  const stop = watch(
    "a",
    async () => ({
      actor: "a",
      epoch: "1",
      scopes: ["public", "team", ...scopes],
      responseScopes: scopes,
      managed: manager ? ["team"] : [],
    }),
    (event) => events.push(event),
  );
  await Bun.sleep(0);
  scopes = ["answer-example"];
  change(scopeTag(scopes[0]));
  await Bun.sleep(0);
  expect(events).toEqual(["access", "gap"]);
  manager = false;
  scopes = [];
  change(scopeTag("authority"));
  await Bun.sleep(0);
  expect(events).toEqual(["access", "gap", "access"]);
  stop();
});
