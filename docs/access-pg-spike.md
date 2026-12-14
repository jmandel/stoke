# PostgreSQL read scope experiment

**Question.** Can a trusted service supply a set of permitted containers once and let PostgreSQL filter records, versions and links before counting and paging?

**Yes, in the synthetic schema.** The [SQL](../scripts/spikes/access-pg.sql) assigns an integer scope to each of 100,000 Task projections. The service has already resolved the actor's permitted scope IDs. A revision must have a visible owner. A link must have two visible endpoints. The database reader has SELECT only. When a scope is missing the reader sees no rows, including public ones. Anonymous requests must explicitly supply the public scope.

Run `bash scripts/spikes/access-pg.sh` from the repository root with Docker. It runs postgres:16-alpine with networking disabled, an in-memory data directory and no application connection. The script exits on a failed assertion and stops its container. The initial distribution puts 1,000 rows in each of 100 scopes. The second distribution puts 95,000 in the public scope and leaves five private scopes.

## Correctness checks

- A reader with scopes 0 and 1 sees 2,000 records and revisions, 1,000 of 99,999 links and the expected IDs on the second page. A direct read outside those scopes returns no record.
- Restricting the same connection to scope 0 yields 1,000 records, hides revision 2 and leaves zero links. A prepared count reflects the change. The reader sees nothing after commit or rollback without a fresh grant.
- The optimized expression below also passed checks on a reused prepared count, links and empty context. These are sequential tests. They do not simulate concurrent revocation.

## Timing

Milliseconds from one local run. Each cell gives median / p95 over 30 warm executions after three warmups. The page query counts the first 50 IDs ordered by descending update key. The timer includes dynamic SQL planning and execution. It excludes grant resolution, setting request context, JSON delivery, network, concurrent writers and application caches.

| Allowed scopes | Query | Inline SQL predicate | RLS with direct setting lookup | RLS with scalar subquery |
| ---: | --- | ---: | ---: | ---: |
| 1 | Page | 0.63 / 0.77 | 2.30 / 2.78 | 0.76 / 0.83 |
| 1 | Count | 0.67 / 0.80 | 0.69 / 0.77 | 0.67 / 0.71 |
| 10 | Page | 0.15 / 0.20 | 0.46 / 0.53 | 0.19 / 0.23 |
| 10 | Count | 1.60 / 1.69 | 1.65 / 1.83 | 1.61 / 1.70 |
| 80 | Page | 0.16 / 0.20 | 0.36 / 0.42 | 0.13 / 0.14 |
| 80 | Count | 9.21 / 9.63 | 151.59 / 155.54 | 9.45 / 9.84 |

The largest difference came from moving the settings lookup and conversion into a statement-level subquery.

```sql
USING (scope = ANY(
  (SELECT nullif(current_setting('stoke.allowed', true), '')::int[])::int[]
))
```

After vacuuming the public-heavy distribution and using Stoke's random_page_cost of 1.1, public page and count p95 were 0.14 and 7.49 ms. One private scope yielded 0.84 and 0.19 ms. Sparse scopes can require scanning more candidates to fill a page. Compare strategies within the same distribution.

## What the result depends on

The service must control the SQL connection and set access inside every transaction. A custom setting is an assertion by the trusted service. A caller allowed to run arbitrary SQL as that role could change it. Use a separate non-owner login without role switching or BYPASSRLS, parameterized statements and no client SQL on the operational database. See [PostgreSQL row security](https://www.postgresql.org/docs/16/ddl-rowsecurity.html) and [SET LOCAL](https://www.postgresql.org/docs/16/sql-set.html). The harness uses a privileged setup connection solely to create objects and switch into the test role.

Every projection that can answer a query independently needs the same protection. The edge test hides rows in the edge table. It cannot redact a display name embedded in a public JSON body. Enforce cross-boundary referencing rules on write. Separate controls are required for exact issue delegations, writes, application caches, external indexes, files, feeds and exports. The experiment does not establish HAPI coverage or measure FHIR endpoint latency.
