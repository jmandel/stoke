// Offline only, in the installer's transaction. Refresh the same definitions
// as a fresh schema without rebuilding indexes or rewriting source history.
import type { TransactionSQL } from "bun";

async function definition(file: string, first: string, after?: string) {
  const sql = await Bun.file(import.meta.dir + "/../" + file).text();
  const start = sql.indexOf(first), end = after ? sql.indexOf(after, start) : sql.length;
  if (start < 0 || end <= start) throw Error("Missing directory scope DDL in " + file);
  return sql.slice(start, end);
}

export async function installDirectoryScope(tx: TransactionSQL) {
  const visibility = await definition("schema.sql", "create or replace function install_visibility", "select install_visibility('resource')");
  await tx.unsafe(visibility).simple();
  await tx.unsafe(`
    do $scope$
    declare rel regclass;
    begin
      for rel in select polrelid::regclass from pg_policy p
        join pg_class c on c.oid=p.polrelid
        where c.relnamespace='public'::regnamespace and polname='visible'
          and polroles=array['engine_reader'::regrole::oid]
      loop
        execute format('drop policy visible on %s', rel);
        perform public.install_visibility(rel);
      end loop;
    end $scope$;`).simple();

  // Security-definer search helpers and the aggregated count view also
  // enforce the scope predicate themselves, before limiting or grouping.
  for (const [file, first, after] of [
    ["indexed", "narrative_keys", "revoke all on function public.narrative_keys"],
    ["indexed", "title_hits", "revoke all on function public.title_hits"],
    ["task-discovery", "issue_context_keys", "revoke all on function public.issue_context_keys"],
    ["text-hits", "text_hits", "revoke all on function public.text_hits"],
    ["content", "content_keys", "revoke all on function public.content_keys"],
  ]) {
    const sql = await definition("search/" + file + ".sql", "create or replace function public." + first + "(", after);
    await tx.unsafe(sql).simple();
  }
  await tx.unsafe(await definition("search/task-counts.sql", "create or replace view public.task_counts")).simple();

  const [events] = await tx`select prosecdef from pg_proc where oid=to_regprocedure('public.queue_event()')`;
  if (events) {
    await tx.unsafe(await definition("events/install.sql", "create or replace function queue_event", "create or replace trigger outbox_queue")).simple();
    if (events.prosecdef) {
      await tx`alter function public.queue_event() set search_path=pg_catalog,public,pg_temp`;
      await tx`alter function public.queue_event() security definer`;
    }
  }

  // A separate workflow login is optional on demo clusters.
  const [installed] = await tx`select roles[1] as workflow from pg_policies
    where schemaname='public' and tablename='receipt' and policyname='workflow_receipts'`;
  if (installed) {
    const { workflow } = installed;
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(workflow)) throw Error("Invalid workflow role");
    const sql = await Bun.file(import.meta.dir + "/contact-privacy.sql").text();
    await tx.unsafe(`drop policy no_contacts on resource;
      drop policy no_contacts on revision;
      drop policy no_contacts on indexed_term;
      drop policy workflow_receipts on receipt;
      ` + sql.replaceAll("@workflow", '"' + workflow + '"')).simple();
  }
}
