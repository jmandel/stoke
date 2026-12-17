# R87 local terminology trial

R92 integrated Community placement search and R4-204, R4-205 and R4-303 in the local generation 15 engine. The [supported subset](engine-search.md#local-terminology) passed the PostgreSQL tests. The full generation 15 rehearsal and release checks are separate from this experiment.

## Why another term

Loading a ValueSet by canonical URL compared a JSON field on each visible revision. Four distinct URLs incurred four scans. A key range can separate ValueSets from unrelated types but still visits the whole ValueSet catalog.

The candidate appends one internal `@canonical` search term for each CodeSystem or ValueSet with a URL. It uses the ordinary index lifecycle. The PostgreSQL plan for 10,000 ValueSets went from a sequential revision scan rejecting 10,002 rows to one `exact_term` lookup followed by primary key reads. A folded digest only narrows the search. Exact URL case, kind, current revision, optional version, active slot and the reader's row permissions still determine the result. Relative IDs use the existing key path.

## Evidence and limits

A disposable PostgreSQL 16 instance ran with one CPU and 1,500 MB of memory. Each synthetic expansion had 24 members. Every tenth ValueSet was private. The 10,000-row catalog averaged 3,832 raw bytes per body. The same Bun engine request harness exercised both candidates with row-level security active for the reader role. Times below are medians of three warm requests in milliseconds.

| Lookup at 10,000 ValueSets | Original | Internal URL term |
| --- | ---: | ---: |
| Relative ID | 2.3 | 1.95 |
| One URL | 405.5 | 1.67 |
| Four distinct URLs | 1,625.6 | 4.02 |
| Missing URL | 420.6 | 0.91 |
| Hidden URL | 412.8 | 0.91 |

A second trial used different URLs across 500 requests at each concurrency, split evenly between single, versioned, four-URL, hidden-negative and permitted-private searches. Every request asserted the matched IDs or an indistinguishable 422 for an unavailable ValueSet. At concurrency one, p95 was 3.3 ms for one URL and 7.2 ms for four. At concurrency eight, with two database connections, p95 was 21.0 ms and 24.3 ms respectively. These tests used a tiny target Task population, local engine calls, no browser and no network proxy. They cannot establish site capacity.

The scoped subset handles complete enumerations and explicit hierarchies. Reject incomplete or filtered expansions, unsupported versions, ambiguous matches, unresolved semantic primitive metadata and unknown hierarchy semantics before any negation. Enforce the 50,000-member budget and separate 8 MiB limits for fetched bodies, materialized system/code pairs and serialized SQL arguments. These bounds do not cap total CPU or memory.

Before rollout, retest the final fingerprint on a populated migration with changing grants and resources, larger target populations and realistic mixed traffic. Retain restore, rollback and search coverage evidence. Keep the engine tracker open until the candidate is integrated and verified.
