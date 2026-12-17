import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { initialize } from "../store";
import { installEvents } from "../events";
import { installRuntimeRoles } from "./index";

// Test the actual migration, read and workflow login boundaries on fresh PG16.
export async function withRuntimeRoles(
  run: (owner: SQL, read: SQL, write: SQL, workflow: string) => Promise<void>,
  poolSize = 1
) {
  const url = process.env.ENGINE_TEST_DB!;
  const admin = new SQL(url!);
  const stem = "roles_" + randomBytes(8).toString("hex");
  const migration = stem + "_migration",
    reader = stem + "_read",
    workflow = stem + "_workflow";
  const connections: SQL[] = [];
  const logins = [migration, reader, workflow];
  try {
    for (const role of logins) {
      const password = randomBytes(24).toString("hex");
      await admin.unsafe("create role " + role + " login noinherit password '" + password + "'");
      if (role !== migration)
        await admin.unsafe("grant engine_reader to " + role + " with inherit false, set true");
      const dsn = new URL(url!);
      dsn.pathname = "/" + stem;
      dsn.username = role;
      dsn.password = password;
      connections.push(new SQL(dsn.href, { max: poolSize }));
    }
    await admin.unsafe("create database " + stem + " owner " + migration);
    const [owner, read, write] = connections;
    await initialize(owner);
    await installEvents(owner);
    await installRuntimeRoles(owner, { reader, workflow });
    await run(owner, read, write, workflow);
  } finally {
    await Promise.all(connections.map((c) => c.close()));
    await admin.unsafe("drop database if exists " + stem + " with (force)");
    for (const role of logins) await admin.unsafe("drop role if exists " + role);
    await admin.close();
  }
}
