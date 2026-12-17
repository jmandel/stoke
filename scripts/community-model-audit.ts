// Aggregate-only inventory for the community model proposal. No identity links
// are made. Never print contact details, raw IDs, role-holder or account names.
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import assert from "node:assert/strict";
import { scopedRead } from "../src/engine/store";
import { parseRevision } from "../src/engine/wire";
import { fieldToken, taskToIssue } from "../src/model";
import { WORK_GROUPS } from "../src/workgroups";
import { isRestricted } from "../src/workflow/replay";
import { jiraSpaceLookup } from "../src/port/jiraSpaces";

function directory(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.transaction(() => ({
      listings: db
        .query(
          `select kind, count(*) rows, count(distinct source_id) sourceIds
        from directory_entries group by kind order by kind`
        )
        .all(),
      keys: db
        .query(
          `select kind, count(*) scopedKeys from
        (select distinct kind, affiliate_code, source_id from directory_entries) group by kind order by kind`
        )
        .all(),
      conflicts: db
        .query(
          `select
        (select count(*) from (select lower(trim(given_name||' '||family_name)) from directory_entries
          where kind='Person' group by 1 having count(distinct source_id)>1)) sharedNameStrings,
        (select count(*) from (select affiliate_code,source_id from directory_entries where kind='Organization'
          group by 1,2 having count(distinct organization_label)>1)) variantOrgLabels`
        )
        .get(),
      leadership: db
        .query(
          `select count(*) rows, count(distinct contact_id) contacts,
        count(distinct unit_path) units, sum(case when coalesce(term_end,'')='' then 1 else 0 end) withoutEnd,
        count(distinct case when exists (select 1 from directory_entries e
            where e.kind='Person' and e.source_id=r.contact_id) then contact_id end) overlappingIds,
        (select count(*) from (select contact_id from directory_roles where contact_id is not null
           group by contact_id having count(distinct unit_path)>1)) multipleUnits
        from directory_roles r`
        )
        .get(),
    }))();
  } finally {
    db.close();
  }
}

// Size the person-profile joins and the Task cutover. This is coverage of
// indexed, current references only. One person can occur in multiple rows.
async function links(tx: import("bun").TransactionSQL) {
  const references = await tx`
    select split_part(t.key,'/',1) as kind,t.code,
      count(*)::int as occurrences,count(distinct t.key)::int as records,
      count(distinct t.value)::int as people,
      count(*) filter(where p.key is null)::int as unavailable
    from term t left join resource p on p.key=t.value and not p.deleted
    where t.code in ('owner','requester','author','involves','sender','member','practitioner','mentioned','action-owner')
      and t.value like 'Practitioner/%'
    group by 1,2 order by 1,2`;
  const [issues] = await tx`
    select count(*)::int as tasks,
      count(*) filter(where r.current_version>1)::int as versioned,
      count(*) filter(where tracker)::int as tracked,
      count(*) filter(where space)::int as spaced,
      count(*) filter(where tracker and space)::int as both
    from resource r left join (
      select key,bool_or(code='tracker') as tracker,bool_or(code='space') as space
      from term where key like 'Task/%' and code in ('tracker','space') group by key
    ) facts on facts.key=r.key
    where r.kind='Task' and not r.deleted`;
  return { references: [...references], issues };
}

async function issues(graph = false) {
  const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
  assert(
    url.hostname === "127.0.0.1" &&
      /^\/journey_[a-f0-9]{32}$/.test(url.pathname)
  );
  const db = new SQL(url.href, { max: 1 });
  try {
    return await scopedRead(
      db,
      { actor: "anonymous", epoch: "public", scopes: ["public"] },
      async (tx) => {
        if (graph) return links(tx);
        const groups =
          await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.kind='Group' and not r.deleted`;
        const spaceOf = jiraSpaceLookup(
          groups.map((g: { body: string }) => parseRevision(g.body))
        );
        const codeOf = new Map(
          Object.entries(WORK_GROUPS).map(([code, label]) => [label, code])
        );
        assert.equal(codeOf.size, Object.keys(WORK_GROUPS).length);
        const trackers: Record<
          string,
          {
            issues: number;
            withoutGroup: number;
            multiple: number;
            unknown: number;
            matchesHome: number;
            differentHome: number;
            noHome: number;
            withLabels: number;
          }
        > = Object.create(null);
        const assignments = new Set<string>();
        let tokenMismatch = 0,
          ownerMismatch = 0,
          trackerMismatch = 0;
        await tx`declare import_issues no scroll cursor for
      select v.body, l.workgroups, l.trackers, l.spaces from resource r
      join revision v on v.key=r.key and v.version=r.current_version
      left join task_listing l on l.key=r.key and l.version=r.current_version
      where r.kind='Task' and r.key like 'Task/jira-%' and not r.deleted`;
        for (;;) {
          const rows = await tx`fetch forward 256 from import_issues`;
          if (!rows.length) break;
          for (const row of rows) {
            const task = taskToIssue(parseRevision(row.body));
            const key = /^tracker-(fhir|cda|up|pss|hta|ballot|baldef)$/.test(
              task.tracker
            )
              ? task.tracker
              : "other";
            const t = (trackers[key] ??= {
              issues: 0,
              withoutGroup: 0,
              multiple: 0,
              unknown: 0,
              matchesHome: 0,
              differentHome: 0,
              noHome: 0,
              withLabels: 0,
            });
            t.issues++;
            if (task.labels.length) t.withLabels++;
            const values = task.fields.workgroup ?? [];
            if (
              JSON.stringify([...new Set(values.map(fieldToken))].sort()) !==
              JSON.stringify((row.workgroups ?? []).sort())
            )
              tokenMismatch++;
            if (
              row.spaces?.length !== 1 ||
              row.spaces[0] !== "Group/" + task.space
            )
              ownerMismatch++;
            if (
              row.trackers?.length !== 1 ||
              row.trackers[0] !== "Basic/" + task.tracker
            )
              trackerMismatch++;
            if (!values.length) {
              t.withoutGroup++;
              continue;
            }
            if (values.length !== 1) {
              t.multiple++;
              continue;
            }
            const code = codeOf.get(values[0]);
            if (!code) {
              t.unknown++;
              continue;
            }
            assignments.add(code);
            const home = spaceOf(code);
            if (!home) t.noHome++;
            else if (home.id === task.space) t.matchesHome++;
            else t.differentHome++;
          }
        }
        return {
          trackers,
          distinctMappedCodes: assignments.size,
          tokenMismatch,
          ownerMismatch,
          trackerMismatch,
        };
      }
    );
  } finally {
    await db.close();
  }
}
// Shape of the flattened input only. Publication still requires all vetoes in
// jiraSelection, including raw revisions and any later restricted copies.
// Optional tab-separated public listing input, one distinct issue per line.
// A missing workgroup is encoded as a dash. Only report totals.
function source(path: string, listing?: string) {
  const old = new Map<string, string>();
  const comparison =
    listing === undefined
      ? undefined
      : { both: 0, sourceOnly: 0, cloneOnly: 0, assignmentDifferences: 0 };
  if (listing !== undefined)
    for (const line of listing.trim().split("\n")) {
      const [key, code, ...rest] = line.split("\t");
      assert(
        /^(FHIR|CDA)-[0-9]+$/.test(key) &&
          code &&
          !rest.length &&
          !old.has(key),
        "Invalid clone listing"
      );
      old.set(key, code);
    }
  const db = new Database(path, { readonly: true });
  try {
    const projects = { FHIR: empty(), CDA: empty() };
    function empty() {
      return {
        rows: 0,
        oneKnown: 0,
        none: 0,
        multiple: 0,
        unknown: 0,
        withLabels: 0,
      };
    }
    const codes = new Set<string>();
    const input = db.query<{ key: string; data: string }, []>(`
      select key,data from issues where (key glob 'FHIR-[0-9]*' or key glob 'CDA-[0-9]*')
        and not exists (select 1 from restricted where restricted.key=issues.key)`);
    for (const { key, data } of input.iterate()) {
      const d = JSON.parse(data);
      if (isRestricted(d)) continue;
      const t = key.startsWith("FHIR-") ? projects.FHIR : projects.CDA;
      t.rows++;
      if (d.labels?.length) t.withLabels++;
      const values =
        d.work_group == null
          ? []
          : Array.isArray(d.work_group)
          ? d.work_group
          : [d.work_group];
      if (comparison) {
        const prev = old.get(key);
        if (prev === undefined) comparison.sourceOnly++;
        else {
          comparison.both++;
          old.delete(key);
          const expected =
            values.length === 0
              ? "-"
              : values.length === 1 && Object.hasOwn(WORK_GROUPS, values[0])
              ? fieldToken(WORK_GROUPS[values[0]])
              : null;
          if (prev !== expected) comparison.assignmentDifferences++;
        }
      }
      if (!values.length) t.none++;
      else if (values.length !== 1) t.multiple++;
      else if (
        typeof values[0] !== "string" ||
        !Object.hasOwn(WORK_GROUPS, values[0])
      )
        t.unknown++;
      else {
        t.oneKnown++;
        codes.add(values[0]);
      }
    }
    if (comparison) comparison.cloneOnly = old.size;
    return { projects, distinctKnownCodes: codes.size, comparison };
  } finally {
    db.close();
  }
}
const [mode, path] = process.argv.slice(2);
assert(
  mode === "issues" || mode === "links" || ((mode === "directory" || mode === "source") && path),
  "Use issues or links with STOKE_CAPACITY_CLONE, or directory or source with a local community.db path"
);
console.log(
  JSON.stringify(
    mode === "issues" || mode === "links"
      ? await issues(mode === "links")
      : mode === "source"
      ? source(
          path,
          process.argv[4] === "--compare" ? await Bun.stdin.text() : undefined
        )
      : directory(path),
    null,
    2
  )
);
