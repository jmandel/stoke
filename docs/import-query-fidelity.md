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

| Jira query tables | Original 25 filters | With 27 more globally shared filters |
| --- | ---: | ---: |
| Exact | 737 | 824 |
| Approximate | 256 | 315 |
| Untranslated | 3,499 | 3,353 |
| Total | 4,492 | 4,492 |
| Parsed as live blocks | 971 | 1,116 |
| Within display limits | 962 | 1,107 |

Both columns are dry runs on the same reviewed pages. The public supplement adds 145 displayable tables on reimport. The 202 other recovered definitions were visible to the signed-in reader but lacked an explicit global grant. They stay out of the public supplement. Another 62 IDs returned HTTP 400. Queries can also depend on projects outside the issue mirror or on unsupported Jira functions.

Run `bun test src/port/childQuery.test.ts` for conversion, paging, invalidation, duplicate parents, unsupported queries and overflow checks.

## Refresh saved filter dependencies

Use a private directory and the dry-run report from the approved inventory. The reader uses Node 24 or later, playwright-core and a signed-in Chrome session at the local debugging endpoint.

```sh
umask 077
node scripts/export-jira-filters.cjs "$report" "$data/jira/jira.db.filters.json" "$work/filters"
```

The reader follows numeric filter references in untranslated queries, including dependencies of recovered filters. It requests the Jira filter definitions, without executing them. Reuse the directory to resume an interrupted run on the same snapshot. Use a fresh directory to refresh sharing permissions.

Both output maps preserve the supplied baseline. The public.json candidate adds only definitions explicitly marked global by Jira. Review the baseline and additions before passing the map to the porter with `--jira-filters` or to workspace.sh through STOKE_JIRA_FILTERS. The private.json comparison also includes definitions visible only to the signed-in account. Keep it and dependencies.json out of the public seed. Missing and unsupported filters retain the original Jira fallback.
