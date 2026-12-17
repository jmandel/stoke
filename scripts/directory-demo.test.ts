import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directoryResources } from "../src/community/directory";
import { readDirectorySnapshot } from "../src/demoDirectory";
import { exportDirectory } from "./directory-demo";

test("reordered public and tailnet exports preserve the same subjects, lists and appointments", async () => {
  const root = mkdtempSync(join(tmpdir(), "directory-order-"));
  try {
    const install = async (audience: "tailnet" | "public", order: string[]) => {
      const path = join(root, audience + ".db"), out = join(root, audience);
      const db = new Database(path);
      db.exec(`
        create table directory_entries(position,kind,affiliate_name,organization_label,given_name,family_name,source_id);
        create table directory_contacts(position,email,phone);
        create table directory_units(path,name);
        create table directory_roles(unit_path,contact_id,display,role,term_end);
        insert into directory_units values ('/unit','Council');
      `);
      // Tied sort fields deliberately make the source order visible.
      order.forEach((key, position) => {
        const person = key.startsWith("person");
        db.run("insert into directory_entries values (?,?,?,?,?,?,?)",
          [position, person ? "Person" : "Organization", "Issuer", "Clinic", person ? key : "", "Lee", key]);
        db.run("insert into directory_contacts values (?,?,null)", [position, key + "@example.org"]);
        if (person)
          db.run("insert into directory_roles values ('/unit',?,?,'Chair','May 2027')", [key, key + " Lee"]);
      });
      db.close();
      exportDirectory(path, out, audience);
      const data = await readDirectorySnapshot(audience === "public" ? out : join(out, "directory"), [], true);
      expect(data.entries.map(e => e.name)).toEqual(order.map(k => k.startsWith("person") ? k + " Lee" : ""));
      expect(data.entries.every(e => /^[a-f0-9]{64}$/.test(e.id))).toBe(true);
      expect(data.entries.every(e => audience === "public" ? e.email === "REDACTED" : e.email?.endsWith("@example.org"))).toBe(true);
      const resources = directoryResources(data, new Set());
      return resources.map(r => [r.resourceType, r.id, r.name, r.entry?.[0].item.reference, r.practitioner?.reference])
        .sort((a, b) => a[1].localeCompare(b[1]));
    };
    const order = ["org", "personA", "personB"];
    const local = await install("tailnet", order);
    const demo = await install("public", order.toReversed());
    expect(local).toHaveLength(8);
    expect(demo).toEqual(local);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
