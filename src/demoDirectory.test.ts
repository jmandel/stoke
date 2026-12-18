import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayData } from "./demoDirectory";
import { directoryScope } from "./community/account";
import { directoryData, directoryResources } from "./community/directory";
import { communityReader } from "./engine/service/directory";
import { withRuntimeRoles } from "./engine/roles/fixture";
import { seed } from "./engine/store";
import { requireGeneration } from "./engine/generations";
import { stage } from "./engine/access/stage";
import { personDetails } from "../client/profileDetails";

const host = "workspace.example.ts.net:8798";
const origin = "https://" + host;
const request = (path = "$community", override = {}, method = "GET") =>
  new Request(origin + "/fhir/Practitioner/" + path, {
    method,
    headers: {
      host,
      "sec-fetch-site": "same-origin",
      "tailscale-user-login": "test",
      ...override,
    },
  });

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "Community requires a same-origin participant and reads only current directory facts",
  async () => {
    await withRuntimeRoles(async (db) => {
      const viewer = { resourceType: "Practitioner", id: "viewer", active: true };
      const account = {
        resourceType: "Practitioner",
        id: "example",
        active: false,
        name: [{ text: "Example" }],
        identifier: [{ value: "private-id" }],
        telecom: [{ system: "email", value: "private@example.org" }],
      };
      await seed(
        db,
        [viewer, account].map((resource) => ({ scope: "public", resource }))
      );
      const login = async () => ({ practitioner: "viewer", method: "picked" });
      const serve = communityReader(db, login, origin, true);
      const person = "$profile?id=example";
      for (const path of ["$community", person]) {
        for (const req of [
          request(path, { host: "stoke.exe.xyz" }),
          request(path, { "tailscale-user-login": "" }),
          request(path, { "sec-fetch-site": "cross-site" }),
          request(path, {}, "POST"),
        ]) {
          const resp = await serve(req);
          expect(resp.status).toBe(404);
          expect(await resp.text()).toBe("");
        }
        for (const actor of [
          {},
          { method: "token", practitioner: "viewer" },
          { method: "import", practitioner: "viewer" },
          { method: "picked", practitioner: "other" },
          { method: "github", practitioner: "example" },
        ]) {
          const resp = await communityReader(db, async () => actor, origin, true)(request(path));
          expect(resp.status).toBe(403);
          expect(await resp.text()).toBe("");
        }
      }
      for (const id of ["_index", "../example"])
        expect((await serve(request("$profile?id=" + encodeURIComponent(id)))).status).toBe(400);
      for (const id of ["absent", "private-id"])
        expect((await serve(request("$profile?id=" + id))).status).toBe(404);
      expect((await serve(request())).status).toBe(503);

      const row = { id: "upstream-id", name: "Example", profile: "example" };
      const resources = directoryResources(
        {
          entries: [
            {
              ...row,
              kind: "Person",
              affiliate: "Directory",
              org: "Listed organization",
              email: "approved@example.org",
            },
          ],
          roles: [{ ...row, unit: "Review group", role: "Co-Chair", term: "Dec 2027" }],
        },
        new Set([account.id])
      );
      await db.begin(async (tx) => {
        await requireGeneration(tx, true);
        for (const r of resources) await stage(tx, r, directoryScope);
        // Other role scopes never enter directory responses, even for the same person.
        await stage(
          tx,
          {
            resourceType: "PractitionerRole",
            id: "old-declaration",
            practitioner: { reference: "Practitioner/example" },
            organization: { display: "Old employer" },
            code: [{ text: "Voting representative" }],
          },
          "member-reports"
        );
      });
      for (const method of ["picked", "github"]) {
        const reader = communityReader(db, async () => ({ method, practitioner: viewer.id }), origin, true);
        for (const path of ["$community", person]) {
          const res = await reader(request(path));
          expect(res.status).toBe(200);
          expect(res.headers.get("content-type")).toBe("application/fhir+json");
          expect(res.headers.get("cache-control")).toBe("private, no-store");
          const bundle = await res.json();
          expect(JSON.stringify(bundle)).not.toMatch(
            /old-declaration|Old employer|Voting representative|private-id|private@example|upstream-id/
          );
          expect(bundle.entry.every((e: any) => e.fullUrl.startsWith(origin + "/fhir/"))).toBe(true);
          const details = personDetails(bundle, account.id)!;
          expect(details.roles.map((r) => r.title)).toEqual(["Co-Chair"]);
          expect(details.listings[0].label).toBe("Listed organization");
          expect(details.memberships).toEqual([]);
          const data = directoryData(bundle.entry.map((e: any) => e.resource));
          expect(data.entries[0].email).toBe("approved@example.org");
        }
      }
      const loopback = communityReader(db, login, "http://127.0.0.1:8123", false);
      const direct = await loopback(request(person, { host: "127.0.0.1:8123", "tailscale-user-login": "" }));
      expect((await direct.json()).entry[0].fullUrl).toStartWith("http://127.0.0.1:8123/fhir/");
      await db.begin(async (tx) => {
        await requireGeneration(tx, true);
        await stage(tx, { ...viewer, active: false }, "public", 1);
      });
      expect((await serve(request())).status).toBe(403);
      expect((await serve(request(person))).status).toBe(403);
    });
  },
  20_000
);

test("displayData allowlists fields and omits unapproved source attributes", () => {
  const input = {
    entries: [
      {
        id: "upstream-id",
        position: 12,
        name: "Person A",
        affiliate: "Test",
        kind: "Person",
        email: "hidden",
        address: "hidden",
      },
    ],
    roles: [{ id: "upstream-id", position: 12, role: "Chair", phone: "hidden" }],
  };
  const expected = {
    entries: [
      {
        id: "1",
        name: "Person A",
        kind: "Person",
        org: "",
        affiliate: "Test",
      },
    ],
    roles: [{ id: "1", name: "", unit: "", role: "Chair", term: "" }],
  };
  expect(JSON.parse(JSON.stringify(displayData(input, undefined, [])))).toEqual(expected);
});

test("projectDirectory includes private contacts only on opt-in and joins by listing position", async () => {
  const { Database } = await import("bun:sqlite");
  const { projectDirectory } = await import("../scripts/directory-demo");
  const base = await mkdtemp(join(tmpdir(), "directory-export-"));
  try {
    const source = join(base, "community.db");
    const db = new Database(source);
    db.exec(`
      create table directory_entries(position, source_id, kind, affiliate_name, organization_label, given_name, family_name);
      insert into directory_entries values(1,'repeated','Person','Test','Org','A','Person'),(2,'repeated','Person','Test','Org','B','Person');
      create table directory_units(path, name);
      insert into directory_units values('unit','Committee');
      create table directory_roles(contact_id,display,unit_path,role,term_end);
      insert into directory_roles values('repeated','A Person','unit','Chair','2030');
      create table directory_contacts(position,email,phone);
      insert into directory_contacts values(2,'b@example.org','555-0112');
    `);
    expect(() => projectDirectory(source, "public")).toThrow();
    expect(() => projectDirectory(source, "tailnet")).toThrow();
    db.exec("insert into directory_contacts values(1,'a@example.org',null)");
    db.close();
    const variants = [
      { email: "redact", phone: "include" },
      { email: "include", phone: "redact" },
      { email: "include", phone: "include" },
      { email: "redact", phone: "redact" },
    ] as const;
    for (const fields of variants) {
      const data = projectDirectory(source, "tailnet", undefined, fields).directory;
      expect(data.entries[0].email).toBe(fields.email === "include" ? "a@example.org" : "REDACTED");
      expect(data.entries[0].phone).toBeUndefined();
      expect(data.entries[1].email).toBe(fields.email === "include" ? "b@example.org" : "REDACTED");
      expect(data.entries[1].phone).toBe(fields.phone === "include" ? "555-0112" : "REDACTED");
      if (fields.email === "include" || fields.phone === "include")
        expect(() => projectDirectory(source, "public", undefined, fields)).toThrow();
    }
    const pub = projectDirectory(source, "public").directory;
    const json = JSON.stringify(pub);
    expect(JSON.parse(json).entries[1]).toMatchObject({
      phone: "REDACTED",
      email: "REDACTED",
    });
    expect(json).not.toMatch(/repeated|@example|555-/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
