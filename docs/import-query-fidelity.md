# Live Jira tables in imported pages

Some TSMG and TA pages list PSS issues where one child both mentions External and remains unresolved. Most of the tables add a Consensus Review constraint on the parent. Stoke converts the Jira ScriptRunner function `issueFunction in parentsOf(...)` into an issue query that also works in the issue workbench.

```text
tracker = PSS AND type = "Project Scope Statement"
AND hasChild = "text ~ External AND resolution IS EMPTY"
AND status = Consensus-Review
```

Stoke runs the inner query once against Tasks with a parent. Both child conditions must hold on the same Task. Stoke follows `Task.partOf`, removes duplicate parent IDs and applies the outer filters to those parents. The list changes as issues change. Jira text search can match comments, while Stoke searches the summary and description. The importer grades these tables as **approximate** for that reason.

Use one positive `hasChild` clause joined with AND. The nested query supports up to 16 simple search parameters. Nested joins, OR inside the child query, child sorting and use in count columns are unsupported. The proxy rejects searches over 1,000 matching child Tasks or 1,000 distinct parents. A failed lookup raises an error. Zero matching children gives an empty table.

## Public release measurement

The 45-space rehearsal covered 31,062 pages. I reran conversion on approved pages containing `parentsOf(`, checking both the parsed issue block and its position within the page's live block limit. All 134 affected pages produced a live table. Of these, 128 constrain parent status and six omit it. A read-only check against the local HAPI mirror found three matching children linked to two qualifying PSS parents, one in Consensus Review. These counts describe that mirror at the time of the check.

| Jira query tables | Rehearsal | Current dry run |
| --- | ---: | ---: |
| Exact | 733 | 737 |
| Approximate | 126 | 256 |
| Untranslated | 3,633 | 3,499 |
| Total | 4,492 | 4,492 |

The dry run reconverts the entire approved export. Of the 993 translated tables, 971 produce parseable blocks and 962 also fit within the per-page display limit. Existing pages need reimport to see it. Unavailable saved filters account for 1,921 unresolved references. The full Jira export contains just 25 saved filter definitions. Another 1,388 tables refer to projects outside the mirror. Of the remaining tables, 71 reference unsupported saved filters, 35 use an unsupported issue function and 84 have other diagnostics. Guessing those queries could turn a narrow agenda into a misleading list.

Run `bun test src/port/childQuery.test.ts` for conversion, paging, invalidation, duplicate parents, unsupported queries and overflow checks.

## Refresh saved filter dependencies

Use a private directory and the dry-run report from the approved inventory. The reader uses Node 24 or later, playwright-core and a signed-in Chrome session at the local debugging endpoint.

```sh
umask 077
node scripts/export-jira-filters.cjs "$report" "$data/jira/jira.db.filters.json" "$work/filters"
```

The reader follows numeric filter references in untranslated queries, including dependencies of recovered filters. It requests the Jira filter definitions, without executing them. Reuse the directory to resume an interrupted run on the same snapshot. Use a fresh directory to refresh sharing permissions.

Both output maps preserve the supplied baseline. The public.json candidate adds only definitions explicitly marked global by Jira. Review the baseline and additions before passing the map to the porter with `--jira-filters` or to workspace.sh through STOKE_JIRA_FILTERS. The private.json comparison also includes definitions visible only to the signed-in account. Keep it and dependencies.json out of the public seed. Missing and unsupported filters retain the original Jira fallback.
