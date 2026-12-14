# Compare Stoke searches with HAPI

Run `bash scripts/engine-diff/run.sh` from the checkout with Docker, OpenSSL and Bun. The script starts the [pinned HAPI image](../../deploy/docker-compose.yml) on an internal network and two disposable PostgreSQL 16 databases. The engine's database uses a random loopback port and generated password. HAPI has no host port. The script removes the containers and network on exit.

## What is compared

The [oracle](../../src/engine/oracle) supplies 19 synthetic resources, expected ordered IDs, related people and access contexts. Stoke's HTTP adapter receives Requests against the complete dataset. The harness uses HAPI's R4 HTTP endpoint against the visible projection for each case. Before switching contexts it removes out-of-scope records individually and PUTs any newly visible resources. Referential integrity checks are disabled on this disposable HAPI server because delegated records may reference people, parents or containers absent from their projection. The harness reads current versions only.

This measures search semantics on permitted records. It cannot establish HAPI's enforcement of permissions, version parity, or performance. See the [partition experiment](../../docs/hapi-partition-spike.md) for the separate isolation question.

- Require successful HTTP status, searchset Bundles, exact totals and matches, page sizes and related Practitioner sets. Follow the server's own next links. Compare included people separately from primary matches.
- Require Stoke's logical ID tie-break on every query. Report any HAPI differences within dates that compare equal. The requests specify one date sort field, so the harness accepts either ordering within that date. Any other sorting difference fails.
- Compare the standard R4 searches. The four searches using Stoke's custom tracker or space SearchParameters run only on Stoke because the harness does not install Stoke's definitions in HAPI.

## Observed results

On 2026-12-14 the driver passed all 22 Stoke cases. HAPI 9.0.0 matched the expected primary IDs, totals, page sizes, included people and date ordering on 18 standard searches across 38 response pages. Fifteen had identical ID order. Three had only equal-date permutations.

| Oracle case | Observed permutation |
| --- | --- |
| all trackers, global order | review before request, report before check |
| ascending order keeps ascending ties | report before check |
| shared person across scopes | review before request |

The exact number of equal-date differences may vary with database execution plans. Stoke always requires ascending logical IDs within each tie.
