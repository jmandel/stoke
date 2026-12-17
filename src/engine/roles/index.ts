import type { SQL } from "bun";

// Cluster bootstrap (role creation and SET memberships) stays outside this
// migration. Accept simple PostgreSQL names only. Never interpolate secrets.
export async function installRuntimeRoles(
  owner: SQL,
  { reader, workflow }: { reader: string; workflow: string }
) {
  const sql = await Bun.file(import.meta.dir + "/install.sql").text();
  const facts = await Bun.file(import.meta.dir + "/workflow-facts.sql").text();
  const intake = await Bun.file(import.meta.dir + "/workflow-intake.sql").text();
  const contacts = await Bun.file(import.meta.dir + "/contact-privacy.sql").text();
  const comments = await Bun.file(import.meta.dir + "/workflow-comments.sql").text();
  await owner.begin(async (tx) => {
    const [identity] = await tx`select current_user as owner,current_database() as db`;
    const names = [identity.owner, "engine_reader", reader, workflow];
    if (new Set(names).size !== 4 || [...names, identity.db].some((n) => !/^[a-z][a-z0-9_]{0,62}$/.test(n)))
      throw Error("Expected distinct dedicated role names and a simple database name");
    const roles =
      await tx`select rolname,rolcanlogin,rolinherit,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,
      (select count(*)::int from pg_auth_members where member=r.oid) as memberships,
      exists(select from pg_auth_members m join pg_roles p on p.oid=m.roleid
        where member=r.oid and p.rolname='engine_reader' and m.set_option and not m.admin_option and not m.inherit_option) as scoped
      from pg_roles r where rolname in ${tx(names)}`;
    if (
      roles.length !== 4 ||
      roles.some((r: any) => {
        const login = r.rolname === reader || r.rolname === workflow;
        return (
          r.rolsuper ||
          r.rolbypassrls ||
          r.rolcreatedb ||
          r.rolcreaterole ||
          r.rolreplication ||
          (r.rolname === "engine_reader" && r.rolcanlogin) ||
          (login ? !r.rolcanlogin || r.rolinherit || r.memberships !== 1 || !r.scoped : r.memberships !== 0)
        );
      })
    )
      throw Error("Expected isolated migration, scoped and runtime roles");
    const grants = sql
      .replaceAll("@workflow_name", "'" + workflow + "'")
      .replaceAll("@workflow", '"' + workflow + '"')
      .replaceAll("@reader", '"' + reader + '"')
      .replaceAll("@database", '"' + identity.db + '"');
    await tx.unsafe(grants).simple();
    await tx.unsafe(facts).simple();
    await tx.unsafe(intake).simple();
    await tx.unsafe(contacts.replaceAll("@workflow", '"' + workflow + '"')).simple();
    await tx.unsafe(comments.replaceAll("@workflow", '"' + workflow + '"')).simple();
  });
}
