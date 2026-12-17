# Discovery evidence, December 14

## What reaches the first page

I reviewed the [eight queries](../scripts/engine-discovery/queries.json) against 55,294 issues, 31,214 pages in 46 spaces and 25,822 appointments from the public search fixture. Each query produced up to ten results per group. I scored only the group that mattered to each job using the [review rubric](../scripts/engine-discovery/review.md). Navigation scores are agent assessments. A separate blinded human review is pending.

| Job | Score / 3 | Effort | Evidence by rank |
|---|---:|---|---|
| a · Today's FHIR-I minutes | 3 | Scan | 5 · cf-513542178 among several subgroups |
| b · Issue key | 3 | Easy | 1 · FHIR-54978 |
| c · Missing asynchronous step | 3 | Scan | 6 · FHIR-35142, 8 · FHIR-35141 |
| d · Annual SDC minutes index | 3 | Easy | 1 · cf-413248438 |
| e · Interval boundaries | 3 | Easy | 1 · FHIR-60118 |
| f · FMG agenda and prior minutes | 3 | Easy | 1 · cf-513542780, 2 · cf-510234552 |
| g · Conditional enablement | 3 | Easy | 1 · FHIR-59262, 2 · FHIR-55182, 3 · FHIR-31077 |
| h1 · Latest FHIR-I minutes | 3 | Easy | 1 · cf-513542178 |
| h2 · Today's FHIR-I call | 3 | Easy | 1 · hl7-call-85497 at 2 pm Chicago time |

Issues and minutes each averaged 3/3. The one call is a separate diagnostic. The prior run on the same fixture differed only in d's page group. That group previously returned ten individual meeting pages without the annual index. The clock is December 7 at 1:45 pm Chicago time. Source edits from later dates remain in the supplied fixture.

A title probe found 33 plausible annual index pages behind queries matching more than 20 titles. A window of 20 titles showed 18 of those pages in the first ten. A window of 80 showed all 33 at rank one with the new numeric token scoring. This is deliberately enriched evidence. The probes were constructed from the source titles. A year plus topic in the global preview can now transfer up to 60 extra page summaries. It requests no extra bodies. Expanded single-type pagination remains unchanged.

The [benchmark](../scripts/engine-discovery/run.ts) replays the query branches, loads resources and runs the shared title ranker. It uses 32 candidates by default, expands the explicit-year title window and always searches narratives. The browser starts with 20 and conditionally searches bodies. Browser requests, UI rendering and the client-side meeting day sort for generic minutes are outside these measurements. The first pass ranged from 15 to 1,950 ms. Ten warm rotations took 3.47 ms median and 355 ms p95 with one reader, PostgreSQL 16, one database CPU and 4 GiB of RAM in a local disposable container. The broad minutes query dominated the tail. Those harness timings do not predict concurrent user capacity.

## Evidence inside minutes

The [passage runs](../scripts/engine-discovery/passages.md) used the same 71,508 precomputed MiniLM vectors for 9,830 minutes pages from 41 spaces. Lexical retrieval required all non-stop words in a passage using PostgreSQL English stemming and cover density. Vector retrieval used exact cosine distance. Fusion pooled unique pages with reciprocal rank fusion and kept the strongest excerpt by rank. A reader graded each distinct excerpt once for that query, reusing the prior blind agent grade for 30 identical excerpts and assigning agent grades for eight additional excerpts with method and rank hidden.

| Directly useful excerpts in ten slots | Lexical | Vector | Fused |
|---|---:|---:|---:|
| Asynchronous processing | 4 | 4 | 5 |
| Removing personal identifiers | 0 | 1 | 1 |
| Decisions without quorum | 0 | 3 | 2 |

Lexical retrieval returned seven, zero and three hits respectively. Empty slots received no credit. For asynchronous processing fusion moved the first useful result to rank one from ranks two and three. For quorum the first useful vector result dropped to rank two after fusion. All three passage rankers missed the target FHIR-I page in the first 30 for both navigation queries a and h. Current titles, space context and dates are important signals for navigation.

### Approximate retrieval

PostgreSQL with pgvector ran in an isolated container with one CPU and 2 GiB of RAM. Each measurement covers the combined SQL lookup and result assembly with one reader, eleven query vectors and three warm passes. It excludes query encoding and network transfer. Recall counts exact first-ten page and passage pairs retained, regardless of their new rank. HNSW scan counts confirmed index use. Two search widths shared each graph. The wider search ran second and may have benefited from warm buffers.

| Index and search width | Median ms | p95 ms | Vector recall / 110 | Fused recall / 110 |
|---|---:|---:|---:|---:|
| Exact scan | 272 | 326 | 110 | 110 |
| Shared HNSW 128 | 78 | 136 | 97 | 104 |
| Shared HNSW 512 | 75 | 126 | 99 | 105 |
| Title and body HNSW 128 | 84 | 130 | 100 | 107 |
| Title and body HNSW 512 | 92 | 136 | 102 | 108 |

The shared graph retained three exact vector hits out of ten for “exchange asynchronous” at both widths. All seven missing hits were titles. Splitting the graphs recovered all ten, but the SDC query then retained six of ten. The split graphs took 23.5 seconds to build, the shared graph 25.6 seconds. Either option added about 139 MiB to a 213 MiB passage table with indexes. Graph construction can vary from run to run.

All runs exercised empty, one-space and two-space scope, a hidden exact match, privileged access and version replacement. The design still requires testing sparse grants and edits under concurrent mixed traffic. HNSW can return too few candidates under restrictive filters. Never use approximate membership for precise FHIR queries, totals or permission decisions.

A repeat of the exact scan under the current comparison harness took 310 ms median and 380 ms p95. Ordered results were byte-identical. The approximate timings use one graph build for each configuration, so the small differences between widths are weak evidence.

## Issue titles

Encoding all 55,294 issue titles locally with quantized MiniLM took 188 seconds on one CPU thread. The [diagnostic](../scripts/engine-discovery/issue-titles.py) ranked the titles by exact cosine similarity. The [combined list](../scripts/engine-discovery/issue-ranks.ts) fused the first ten lexical and semantic hits while preserving direct identifier lookup. These comparisons use the ten issue slots for each query. An absent hit means it fell outside that list.

| Task | Lexical | Vector only | Combined |
|---|---|---|---|
| b · FHIR-54978 | First | Absent | First |
| c · Missing asynchronous steps | FHIR-35142 sixth and FHIR-35141 eighth | Both absent | FHIR-35142 tenth, FHIR-35141 absent |
| e · Boundary interpretation | FHIR-60118 first | Absent | FHIR-60118 fifth |
| g · Conditional enablement | Several distinct constraints and answer type reports | FHIR-17837 first and FHIR-12954 third, plus unrelated questionnaire questions | FHIR-17837 first, FHIR-59262 second and FHIR-55182 third |

The smaller test with 2,050 titles suggested fusion *improved* FHIR-35142 to fifth. The full corpus reversed that conclusion. Many more topically similar issues competed with the actual missing step. Retain the current lexical title ranking and direct identifiers. For broader informational searches the passage evidence supports further testing of semantic candidates with visible, authorized excerpts. No vectors are served to the interactive application.

## Live palette on the full import

[Chromium replay](../scripts/engine-discovery/browser.cjs) runs against a loopback Stoke rehearsal. Pass the origin to Node and optionally a new path for private review data. It blocks requests outside the rehearsal, records frames from the input event, emits aggregate timings and optionally saves the displayed text and destination for every initial group. No live server or imported login is needed.

This is a new review on December 14 with the browser's clock and explicit space filters for a, e and h. The earlier December 7 review used a different corpus, clock and space boost. Scores below are agent judgments using the [same rubric](../scripts/engine-discovery/review.md). Human review is still outstanding. All times include typing debounce on a single loopback browser with warm PostgreSQL. Three first links changed before the final frame. Separate results for [concurrent load](engine-capacity.md#time-to-a-stable-search-result) measure callbacks.

| Job | First primary / settled primary / complete ms | Score and effort | Evidence |
|---|---:|---|---|
| a · FHIR-I minutes | 234 / 234 / 252 | 2, scan | The latest regular meeting in the preview was Dec 7 at 4, under three subgroup results. No Dec 14 regular minutes were visible. |
| b · Exact key | 147 / 147 / 147 | 3, easy | FHIR-54978 alone |
| c · Missing asynchronous step | 154 / 154 / 237 | 1, difficult | FHIR-35176 at 1 was related. Neither missing-step issue appeared among the ten issues. |
| d · SDC index | 168 / 168 / 234 | 3, easy | 413248438 at 1 |
| e · Prefix boundaries | 120 / 120 / 186 | 3, easy | FHIR-60118 at 1 |
| f · FMG agenda and previous minutes | 152 / 152 / 204 | 2, scan | Dec 9 and Dec 2 at 1 and 2. No upcoming agenda in the ten pages. |
| g · Conditional enablement | 145 / 145 / 213 | 3, easy | FHIR-59262, FHIR-55182 and FHIR-31077 at 1–3 |
| h · Infrastructure | 130 / 181 / 234 | 3, easy for minutes | Latest regular minutes 513542178 at 1. Today's call cannot be graded from a late evening search for upcoming calls. |
| Global minutes | 123 / 141 / 175 | 3, easy | Dec 14 minutes 515408763 at 1. Previously a Jan 14 agenda was first and today's meeting was third, labeled with its Dec 12 edit date. |
| Epic | 149 / 166 / 316 | 2, scan | Seven page titles followed by three body excerpts. Imported table syntax still clutters the text. |
| Pasted co-chair title | 120 / 120 / 256 | 3, easy | 515408763 at 1 |

For generic minutes, title hits still precede incidental mentions. Within each tier, order meetings through the user's local day latest first, then future meetings nearest first. Prefer the explicit event date, then a valid numeric or English month-first date in the title, then the edit day. This sorts the retrieved window only. The server still selects candidates by edit date, so a newly edited old page can crowd out a relevant meeting.

### Where the synthetic search corpus misled us

The [original exporter](../scripts/engine-discovery/export.ts) inserted workgroup and specification into the test Task narrative. The imported narrative for FHIR-35141 and FHIR-35142 contains “asynchronous” while “exchange” only occurs in the structured specification FHIR-us-exchange-routing. Thus the earlier success on c did not transfer. Changing FHIR narrative search would silently change exact queries.

A [disposable PostgreSQL experiment](../scripts/engine-discovery/task-context.sql) sampled 161,196 imported Tasks under the public reader grant. It splits punctuation before indexing title, workgroup and specification together. It requires all words and at least one word from the title. The temporary GIN index was 5,560 KiB excluding the heap. Projection took 2.45 s and index creation 0.59 s. Seven small top-ten probes took 0.39–1.24 ms each, excluding HTTP, resource hydration, live permission checks and write maintenance.

Both missing-step issues returned at 3 and 4 for c. FHIR-60118 stayed first for e. PostgreSQL's default parser treated dotted element paths as host names and found only three results for g. Splitting punctuation recovered ten, but plain frequency ranking put FHIR-59262 and FHIR-55182 at 5 and 6. Preserve strong title matches. Evaluate this as a supplemental discovery source before narrative-only hits, showing the matching specification or group. It remains an experiment. A live implementation needs transactional index maintenance, scope and key checks at request time, deduplication and continuation tests.

### Cross-field issue discovery on the full import

The [native option](engine-search.md) now uses an [expression index](../src/engine/search/task-discovery.sql) on the transactional Task listing. PostgreSQL intersects terms across the summary, workgroup and specification. At least one term must appear in the summary and one must be missing from it. The server unions these keys with narrative hits before filtering and pagination. The index lookup enforces the active generation, readable scopes and individual key grants. The resource read independently enforces row security. Updating a specification replaces its postings on commit. No separate rebuild queue is involved.

The palette and expanded search use this for unquoted multiword issue searches on capable servers. They show the contributing field from the authorized issue. When reranking the retrieved window, summary matches precede cross-field evidence, which outranks incidental body matches. The workbench still searches narrative text. Phrases cannot span fields.

R19 repeated the 11 Chromium tasks using imported narratives. For **exchange asynchronous**, FHIR-35176 stayed first. FHIR-35142 and FHIR-35141 appeared at positions 2 and 3 with the matching specification visible. I scored task c **3, easy** on agent review. The top three for **questionnaire enableWhen** stayed FHIR-59262, FHIR-55182 and FHIR-31077. FHIR-60118 still led **search prefixes**. The exact key returned just FHIR-54978. The scoped **FHIR Infrastructure** search also changed the issue group because its workgroup covers part of the query. That task targeted navigation and its issue results still need independent review.

This sample cannot establish overall recall or the best ranking weights. The candidate window still favors recent edits. A human relevance review should include broader vocabulary and ambiguous workgroup names. See [mixed load and write cost](engine-capacity.md#cross-field-issue-discovery).

## Meeting names and recent minutes, December 15

A returning participant can type `FHIR-I minutes`, `FHIRI minutes`, or `FHIR Infrastructure minutes` without leaving a different space. A unique code in a minutes query adds the visible space name and known spellings as alternative title literals. Only an explicit space qualifier limits results. This expansion is for page titles. Issues, narrative search, dated queries and pasted titles retain their own predicates. Unknown or ambiguous names keep ordinary text semantics.

The palette and expanded results favor whole series names over substring accidents such as **oo** in Tooling. For a single selected space with bare minutes, a main meeting outranks a subgroup within the same Monday–Sunday week. Newer weeks still lead. Global and multi-space minutes keep date order. A future meeting or heading for a future year falls behind past meetings of the same series. This is a ranking preference within the retrieved window. It can miss older edits, and users seeking a newer subgroup may need to type that subgroup.

### Chromium replay

Run `node scripts/engine-discovery/browser.cjs http://127.0.0.1:PORT PRIVATE_NEW_FILE` against an isolated import. Append `--protocol-clock` to fix the browser at the review time in Chicago. This changes neither database timestamps nor the server clock. The 19 cases include eight jobs, global minutes, Epic and nine navigation probes. Start a fresh browser for each run. No reported search failures in three final local runs. The last column measures the median time until the first page or issue link settled, including debounce. The earlier columns are single runs on the same import with warm PostgreSQL. These are diagnostic samples, not capacity estimates.

| Query | First page before → after | Before ms | Aliases with generic SQL ms | Aliases with ordered listing ms |
|---|---|---:|---:|---:|
| FHIR-I minutes | March 2023 subgroup → Dec 7 regular minutes | 150 | 591 | 126 |
| FHIRI minutes | September WGM → Dec 7 regular minutes | 207 | 552 | 136 |
| FHIR Infrastructure minutes | Dec 7 regular minutes retained | 135 | 129 | 132 |
| OO minutes | Future Tooling meeting → OO Meeting Minutes index | 172 | 1067 | 142 |
| FMG minutes | Dec 9 agenda/minutes retained | 141 | 525 | 137 |
| space:FHIRI minutes | Dec 10 SDC → Dec 7 regular minutes | 186 | 216 | 208 |
| minutes | Dec 15 EHR, Dec 14 co-chair at 1 and 2 throughout | 143 | 132 | 125 |

For job a at the Dec 7 protocol clock, regular minutes 513542178 rose from second to first. Agent assessment **3, easy** for that task. Independent human review is pending. Both unscoped code spellings moved that page from outside the ten visible pages to first. The OO index 413244871 is a navigable starting point, with no claim that it contains recent minutes. Nov 30 minutes 510233884 and the pasted co-chair title 515408763 stayed first for their explicit queries. A frozen Dec 7 global search still starts with Dec 3. The later import contains edits after the simulated date, and retrieval by modification date can exclude relevant earlier pages before ranking.

## R71 · Would narrative relevance alone improve discovery?

**Keep the current discovery ordering.** The candidate is useful for studying explicit FHIR relevance sorting. On its own it misses the two most important clues for common Stoke jobs, the meeting date and issue context outside the narrative.

[Replay the comparison](../scripts/engine-discovery/rank-review.sql) in psql on the imported generation 11 clone. I reviewed every returned title and rank in the relevant type's first 20 results, 324 rows across six tasks and three orders. This is an agent assessment using the [job rubric](../scripts/engine-discovery/review.md). Independent human ratings remain outstanding. The first two minutes jobs seek the Dec 7 regular meeting. The additional all-space job seeks recent meetings at the Dec 14 import. The import contains later edits and future agendas. Dates in the results are revision dates, which can differ from dates in titles.

Each arm uses the same public imported narrative matches for one type, excluding templates and synthetic fixtures. Date sorts by descending document time. Density replicates the single-term scoring formula from Neon revision `9d9cfc8` for one plain-text search parameter. It takes two parts title or summary and one part body, using `ts_rank_cd` with flag 32, rounds to six decimals and breaks ties by resource key. Length adds logarithmic document-length normalization (flag 33) to the body only. All three arms use the same scope and positive words. This diagnostic excludes the UI's separate title and cross-field retrieval, grouping and meeting recognition. Assessments reflect what could be identified from the titles.

| Job | Hits | Date | Density | Length | First-page evidence |
| --- | ---: | --- | --- | --- | --- |
| a · minutes in FHIR-I | 1,320 | 3 scan | 0 difficult | 0 difficult | Regular minutes 513542178 were seventh by date and absent from both scored windows. Density led with Rotterdam WGM, length with June 2025. |
| h1 · FHIR Infrastructure in FHIR-I | 447 | 3 easy | 2 difficult | 2 difficult | Same page ranked 3, 19 and 16. Both scores led with Oct 5. |
| Recent minutes in all spaces | 19,428 | 3 easy | 0 difficult | 0 difficult | Date led with Dec 14 co-chair minutes 515408763 and had Dec 15 EHR at 16. Both scores led with the 2019 OO archive 66939115 and missed both recent pages. |
| c · exchange asynchronous | 10 | 1 difficult | 1 difficult | 1 difficult | FHIR-35176 moved from 5 to 1, but neither FHIR-35142 nor FHIR-35141 was in the candidate set. The missing-step thread was not identifiable. |
| e · search prefixes in FHIR-I | 21 | 3 easy | 3 scan | 3 scan | FHIR-60118 moved from first to fourth. FHIR-53986 led both scored lists. |
| g · questionnaire enableWhen | 18 | 3 scan | 3 scan | 3 scan | Date led with FHIR-59262. Scores led with older extension issues 17837 and 19023 and put 59262 at 16. Both retained several concrete examples including 31077 and 23788. |

Rank cannot recover omitted candidates. The earlier cross-field Chromium run put the missing-step issues second and third. The existing palette also put the regular FHIR-I minutes first. Protect those results when evaluating future semantic reranking. Keep the explicit FHIR score experiment separate from the decision to change application defaults.

Neon's separate PostgreSQL 16 run on 143,533 resources reported a warm median around 2.5 seconds for a broad scored Composition search for FHIR across 22,200 results. That is a different corpus and host. The local replay checks relative ordering only. The follow-up experiment compares exact set-based evaluation with correlated lookups, preserving every matching result and access restriction.

## R75 · Which text should comment search find?

Use `bun scripts/engine-content-scope.ts` with `STOKE_CAPACITY_CLONE` pointing at the disposable imported journey clone. The [read-only comparison](../scripts/engine-content-scope.ts) counts visible Communications once under the public reader role. It compares the existing per-payload word index with a deliberately broad PostgreSQL `jsonb_to_tsvector` control over every string value in the same current revision, including metadata. It does not score phrases or index field names, numbers or booleans. Multiword queries in that control may match across fields.

| Words | One payload | Any string fields |
| --- | ---: | ---: |
| epic | 170 | 170 |
| quorum | 42 | 45 |
| ballot review | 206 | 207 |
| minutes | 1,280 | 1,281 |
| fhir | 13,225 | 13,318 |
| fhir infrastructure | 220 | 221 |
| hl7 | 2,176 | 2,227 |
| jira | 2,422 | 106,228 |
| comment | 6,061 | 6,064 |
| completed | 534 | 110,671 |
| practitioner | 720 | 722 |

The broad control retained every payload match across the eleven probes. It matched every visible Communication for `completed`. For `jira`, 103,806 additional hits had no matching message. A comment snippet would have no matching words to highlight in those rows. These are scope differences, not human relevance grades.

The [discovery client](../client/discovery.ts) now requests `payload-text` on supporting native readers, with compatibility for older servers. The same field works in ordinary reverse chains and in a correlated `_filter`, including literal substrings and phrases. The existing PostgreSQL payload index serves it. The [contract tests](../src/engine/search/full-text.test.ts) exercise split payloads and restricted comments.

This was the generation 12 baseline. R76 below implements the two search scopes separately.

## R76 · Communication content and date order

Generation 13 appends a single [content posting](../src/engine/search/text.ts) per live Communication. Primitive values come from the R4 wire metadata. A partial [GIN index](../src/engine/search/content.sql) matches words across values. Phrase and literal substring checks inspect individual values. The same active slot, grant, delegation and resource snapshot govern matching, counts and pagination. Comment discovery continues to use the existing per-payload index. See [search semantics](engine-search.md) and [upgrade instructions](../src/engine/generations/README.md#upgrading-communication-content-search-generation-13).

### Import and write costs

On a disposable PostgreSQL 16 clone with two CPUs and a 1,280 MiB database memory limit, the offline transaction took 42.55 seconds for 110,671 Communications. This blocks writes. The indexed term relation including indexes grew by 239.3 MiB from 11.67 GiB. The WAL position advanced by 665.8 MiB. A fresh extraction verified 889,643 postings over all 110,671 Communication heads. The rest of the graph was outside this verification. All eleven public count pairs matched the independent R75 controls above. The control includes raw strings so equivalence on this particular corpus does not imply equivalence for arbitrary FHIR records.

A separate write probe replayed 600 imported public Communication bodies in two fresh databases, followed by payload edits on the same records. Referenced resources were seeded first. The older arm disabled the new posting and index and retained the generation 12 fingerprint. Alternating blocks of 100 transactions shared the same server. Exclude the first block of each operation per arm. WAL includes other server activity and checkpoint effects.

| Operation, 500 samples per arm | Earlier p50 / p95 | Gen 13 p50 / p95 | WAL bytes per transaction, earlier → gen 13 |
| --- | ---: | ---: | ---: |
| Create | 5.41 / 8.84 ms | 5.25 / 7.89 ms | 16,285 → 17,485 |
| Edit | 6.19 / 9.15 ms | 4.92 / 8.62 ms | 9,028 → 10,963 |

Budget for increased WAL. These short isolated timings do not establish a write throughput improvement under load.

### Large word sets and sorting

The initial whole-record lookup took 149 ms to return 106,228 keys for `jira`. PostgreSQL estimated 1,000 and performed a separate date lookup for every key. The full plan took 3.28 seconds. The revised [date fallback](../src/engine/query.ts) checks the actual candidate count. Through 4,096 rows it retains individual lookups. Above that it joins against a single pass over visible dates. The threshold selects work, never truncates matches. [Regression coverage](../src/engine/generations/content.test.ts) crosses the threshold with tied dates, absent dates and a delegated grant.

Run [engine-content-scope.ts](../scripts/engine-content-scope.ts) with `--compare PATH_TO_EARLIER_GEN_13_TREE` on an isolated imported clone. Both readers need the new content posting. Each arm used a fresh reader per call and the same database pool. Four rotated passes over the eleven terms plus a quoted phrase alternated arm order. Each requested 20 newest hits and included their parents. All 48 pairs had identical entries. This is engine time with a warm database, without browser rendering, HTTP or simulated contention.

| Measurement | Per-key plan | Adaptive plan |
| --- | ---: | ---: |
| Overall p50 | 25.7 ms | 25.6 ms |
| Overall p95 | 2,718 ms | 428 ms |
| Median for jira | 2,731 ms | 461 ms |
| Median for fhir | 160 ms | 144 ms |
| Median for comment | 97 ms | 133 ms |
| Median for epic | 12 ms | 24 ms |

A second paired run after the eleven count controls again matched all 48 pairs. Overall p95 went from 808 to 400 ms and median `jira` from 844 to 393 ms. Cache state and concurrent work were uncontrolled. The tail improvement is concentrated in one very broad search. The crossover depends on storage and cache residency. Investigate mid-sized sets and variation across runs before drawing a capacity conclusion. Reusing a reader with identical queries gave single-digit median times from its bounded window cache and would have masked the slow plan.

## R78 · Search by role and task

The [job deck](../scripts/engine-discovery/jobs/README.md) adds five provisional personas, 40 jobs and 80 attempts. The original decks stay frozen. Only the 25 development jobs went to Neon. The remaining 15 jobs await a ranking freeze. A condition for success describes what someone could do next. Review the complete first page of each relevant group, allow multiple valid destinations and record misleading near matches. An exact filter failure is a separate defect.

### Coverage and local checks

Neon's public comparison includes 31,397 Compositions (31,233 eligible published wiki pages), 161,196 Tasks, 109,909 Communications and 26,694 Appointments. FHIR Infrastructure has 1,439 eligible pages and 9,860 workgroup Tasks including 1,048 open. FMG has 707 eligible pages and Orders and Observations has 3,097. Every attempt runs against the collection with ordinary permissions and scope.

The local generation 13 journey clone includes prior workload fixtures. It has 31,755 public Compositions, 161,576 Tasks and 110,671 Communications. Compare variants within each snapshot. Local grouped search retained 708 displayed rows across the 50 attempts after the compiler fix, including repeated hits across attempts. No invalid queries or reported request failures. Six attempts lacked the target group, including two with no results anywhere. Group presence alone says nothing about relevance.

| Task | Local review of attempts A and B, 0 to 3 | Evidence and effort |
| --- | --- | --- |
| D01 chair, regular call | 3 easy / 0 difficult | December 7 minutes 513542178 ranked first for the short query. Adding “infrastructure minutes December 7” lost the meeting entirely among six pages. |
| D08 editor, replay semantics | 0 difficult / 3 easy | Symptom wording returned six pages and no issues. The second query returned FHIR-59747 first, addressing multiple events affecting one resource. |
| D11 implementer, changing study identifiers | 2 scan / 3 easy | The glossary 506659657 explains coercion and broken references. It moved from second among ten to the only page. Its title alone gives little indication of the answer. |
| D16 reviewer, link to request | 3 easy / 3 easy | The intended release 4 request 510232189 ranked first both times, despite an unimported form. |
| D17 reviewer, verify approval | 2 scan / 3 scan | The same pasted title as D16B exposes the shell first. FMG record 510234552 at rank 3 records conditional approval but the release is hard to identify. Scoped wording brings FHIR-I minutes 510233884 to rank 1 with the release and a 9–0–0 motion. The two groups made different decisions. |
| D25 triager, reopen a specimen report | 3 easy / 3 easy | FHIR-60141 was the only issue from both the remembered description and key. |

These are local agent spot checks with known sources. They are neither independent user ratings nor a test-set score. A source inspection may establish that the document helps while the displayed result still leaves the reader guessing.

D22 caught a compiler failure. Both the imported OO space and its tracker option say Orders & Observations. A person typed “Orders and Observations”. Both attempts initially returned zero. Resolving the text against declared workgroup options returned 24 open issues for text and 17 for summary. All 41 displayed rows had the right workgroup and open state. All four FHIR-I queue pages also passed tracker, workgroup and open-state checks (161 displayed rows). The other 48 attempts retained identical results. See [the ownership and search model](workspace-architecture.md#spaces-workgroups-and-trackers).

### Neon development comparison

The first blinded agent review reported four ParadeDB wins, five stock PostgreSQL wins and 41 ties over the 50 attempts. The parent checked all 50 raw queries against the frozen development file, recounted wins and losses from individual ratings, and inspected selected paired results. Ties include unaccelerated surfaces and common failures. This is a comparison of lab variants before the local D22 fix. Neon preserved the original D17 ratings and added a source check. Both arms led to the conditional FMG review via the pasted title. For the scoped approval query, stock surfaced the FHIR-I motion first and missed the FMG review. ParadeDB missed both in the first ten. The local reviewer gave stock 3 for a clear recorded motion. Neon gave it 2 because the second group's decision was absent. Future rubrics should distinguish finding a vote from documenting all required approvals.

* Both editor wins came on the first attempt. For D08A the alternative surfaced FHIR-59748 first. Stock returned no issues. D09A surfaced FHIR-56044 ahead of a different bundle problem.
* The chair lost both D02A and D05B. The alternative filled the first page with older minutes, missing recent SDC and FMG records found first by stock. In D11B it moved the useful glossary from first to tenth.
* Test recency and series handling separately from issue retrieval. Check whether a symptom query can reach a concrete issue without knowing the operation name. Preserve the structured queue controls across variants. Do not select a backend from the overall mean or assume one persona's workload dominates.

The comparison is exploratory. No production switch or capacity claim follows from these results. Human review, held-out runs and matched capacity measurements remain open.

### R80 · Showing the source of a match

Reran the frozen R78 development deck on the same public imported generation. Meeting title queries can use a remembered English day against both printed and numeric spellings. A direct issue key also looks for page citations. Check tracker codes before treating a bare hyphenated identifier as an issue. D01B now opens 513542178 first, D03B returns three FHIR-I records alongside the issue, and D06B finds FHIR-59744 for the literal source spelling `bld-7`. The other 47 attempts kept identical grouped destinations and ordering. Four attempts still missed their primary group (D08A, D12A, D14A, D15A).

The compact FHIR extension and browser fallback now use the same passage selector. Prefer the literal expression, then nearby distinct words missing from the title. Keep original characters and limit each passage to 190 characters, widening to 250 for long spans, plus ellipses. Both search surfaces mark matching text. D11B shows the UID coercion language. D17B shows the 9–0–0 motion in FHIR-I minutes. A page mention still cannot establish the outcome of a different group's review. Some previews include Markdown link targets.

On the disposable local clone, held the updated queries fixed and alternated old and new passage selection in ABBA order twice. Each pass made 217 calls for 50 attempts. All eight passes had identical grouped destinations, order and continuation flags, 714 visible rows and zero failed sources. The original literal selector produced 47 excerpts (8,356 UTF-8 bytes total). The new selector produced 218 (40,841 bytes). These are excerpt bytes alone. No extra retrieval is needed for the new selector.

| Selector comparison | Old p50 / p95 | New p50 / p95 |
| --- | --- | --- |
| First attempt, tokenizing each candidate narrative | 49 / 88 ms | 55 / 125 ms |
| Revised, merging bounded substring scans with a Unicode fallback | 52 / 93 ms | 52 / 105 ms |

These are pooled local completion times across 200 attempts per arm in each comparison, including structured queries. The revised selector preserved every excerpt from the first attempt. There is still a tail cost. These runs measure neither concurrent capacity nor human usefulness. The validation deck stayed sealed.

### R81 · Partial issue matches

**Decision.** Keep the existing issue search. A compact list of partial matches can help a person rephrase a query, but displaying them as ordinary matches would overstate the evidence.

The [SQL diagnostic](../scripts/engine-discovery/jobs/issue-probe.ts) uses the frozen development inputs. Run it with Bun and STOKE_CAPACITY_CLONE inside the same isolated environment as the job runner. Keep stdout private. It creates a temporary GIN index inside a public engine_reader transaction over 161,576 visible Tasks. Each document contains its normalized summary at weight A and first note at weight D. The table and index occupied 96,854,016 bytes together and took about 23 seconds to build on the local clone. This estimates retrieval potential on a fixed audience. It says nothing about authorization overhead on a shared index, updates or application latency.

Use all 20 unscoped masthead inputs containing multiple plain English words, even when the desired result is a page. Leave explicit scope, punctuation, identifiers, workbench queries and the validation split alone. Compare an English dictionary conjunction with a second arm that retains the first list and fills vacant positions with matches missing one distinct stem. Require at least two stems. Rank by cover density with logarithmic document length normalization, then modification time and resource key. Verify the original list is an identical prefix, with stable and unique keys in both arms.

| SQL arm, two observations per input in ABBA order | Median | p95 | Max |
| --- | ---: | ---: | ---: |
| All stems | 1.7 ms | 19 ms | 135 ms |
| Add partial suggestions | 7.4 ms | 21 ms | 125 ms |

The unselective D18B query dominates both maxima. A preliminary broad union that counted matches after pulling candidates took up to 1.52 s. Conjunctions let PostgreSQL intersect postings before scoring. The number and construction cost of those probes grow with the number of distinct stems. These measurements cover only the short inputs above.

**Inspect the evidence.** The following are exploratory checks, pending independent human review.

* D08A returns ten suggestions. The leading id-only payload proposal FHIR-30719 gives no assurance that two changes to the same resource can be replayed distinctly.
* D09A reaches FHIR-56044 in seventh place. It specifically discusses missing search mode and self links. A superficially strong bundle type match comes first.
* D12A gets two complete matches about input prompts and PractitionerRole wording. The first suggestion, FHIR-22770, addresses duplicate patients at rank three and still needs more evidence for the conditional create precondition.
* D14A gets ten suggestions. A proposal for comma-separated operation values at rank three does not explain escaping a literal comma in a search request.
* D15A gets no match for “webhook credentials”. D15B puts FHIR-60126 first with the endpoint authorization wording. Stemming alone cannot bridge this vocabulary gap.

**Preview costs.** A separate instrumented run of the ordinary app on D11A spent 68 ms selecting excerpts across 2.7 million characters, versus 21 ms matching pages. Avoiding redundant whitespace replacement preserved every group and excerpt on eight passes of the R80 workload. Page arrival p50 / p95 went from 43 / 116 ms to 38.5 / 111 ms. Overall completion moved from 61 / 111 ms to 59 / 110 ms. Run variability makes a broad latency claim unwarranted.

## R118 · Finding a remembered title

A single existing misspelling can defeat a dictionary. In the isolated generation 15 public snapshot, one imported page title contained “mintues” and 9,840 contained “minutes” as a normalized token. Limiting corrections to unseen terms returned only the misspelled title. Allowing a suggestion for a rare word preserved that first hit and found nine minute titles. The same threshold also suggested “field” for “filed”, “trial” for “trail” and “unclear” for “nuclear” in issues. There were 184 rare-word candidates in issue summaries and five in page titles. These are possible ambiguities, not a measured error rate.

**Recommendation.** Keep the literal results. Offer the alternative as an explicit second search that retains any chosen scope. Never silently rewrite identifiers, structured filters or the FHIR request. A title suggestion still needs separate UI and access tests, human judgments and a latency budget before enabling it. For short minutes queries, test a date or space refinement as well. Correcting the spelling cannot identify which meeting a person meant.

### Local measurement

The [SQL study](../scripts/engine-discovery/jobs/title-recall.sql) ran as a public reader in one repeatable snapshot, generation 15, stamp `6a030609-bae9-45c7-943d-ce54d01a4c39`. It included 31,396 imported page titles and 161,196 imported issue summaries. It excluded the 449 synthetic load-test issues. Of these titles, 9,834 matched the standalone minutes cohort rule and 53,269 issues came from FHIR. Cohort selection uses the original title. Vocabulary counts use punctuation-normalized titles, so their counts can differ.

The [sampling protocol](../scripts/engine-discovery/jobs/README.md#known-title-diagnostics) produced 970 altered full titles and 964 fragments. The score is the number of times the intended document appeared in the first ten. “Clean” uses the original words with the current substring finder. “Literal” uses the altered query. “With suggestions” fills vacant positions after all literal hits, in the same order, with deterministic term ranking for alternatives. The test verified that every literal hit kept its position.

| Change | Attempts | Clean | Literal | With suggestions | Target first |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full title, swapped letters | 256 | 240 | 0 | 245 | 225 |
| Fragment, swapped letters | 254 | 109 | 0 | 140 | 68 |
| Full title, abbreviation | 256 | 238 | 0 | 242 | 212 |
| Fragment, abbreviation | 255 | 90 | 0 | 97 | 39 |
| Full title, vocabulary pair | 202 | 202 | 2 | 202 | 188 |
| Fragment, vocabulary pair | 201 | 126 | 1 | 114 | 52 |
| Full title, dropped final s | 256 | 239 | 239 | 239 | 207 |
| Fragment, dropped final s | 254 | 106 | 92 | 92 | 46 |

The corrected query can outperform clean input because the stock title finder prioritizes recency, while suggestions also use term proximity. For typos in fragments, the target returned in 57 of 64 FHIR cases and 26 of 63 minutes cases. Only seven of those minutes targets came first. English stemming added no target hits after substring matches in this sample. Testing the opposite inflection direction and body queries remains worthwhile.

The abbreviation and vocabulary pairs also generated the substitutions. These results measure the opportunity **if the right mapping is known**. They provide no independent evidence that a person intended the expansion or that the other results were helpful. This is an offline comparison of title retrieval only. No validation task, live index, query contract or application behavior changed.

## R127 · Grouped search continuation

The [client](../client/discovery.ts) ranks a window. Page titles start in descending edit date and issue summaries in descending modification time, with resource ID as the secondary key on direct requests. The ordinary window is 20 matches. An explicit year plus a topic can expand the initial page title window to 80. Authored and local probes can add candidates outside that window. Grouped search shows ten per group initially. It prefers direct destinations, then primary groups with title matches, then body-only primary groups.

The [preview ranker](../client/rank.ts) adds 500 for a direct match. Its text contribution is 120 for an exact title, 85 for a substring, 65 for all words, 45 for a cross-field issue match or zero otherwise. Matching whole numeric tokens can add 40. Other boosts are 14 for personal involvement, 8 for the current space, 5–22 for a recent visit and up to 40 for recency, halving at 60 days. Equal totals keep candidate order, with the main title request preceding the authored probe regardless of response timing. Meeting-day and minutes rules can reorder this preview. These weights can let a recent body match overtake an old title.

**Show more** reveals buffered rows before requesting further windows. Title and narrative offsets advance independently. If either request fails, retry uses both original positions. Newly fetched titles precede narrative hits within the batch. Already displayed rows keep their positions. Page identity follows the immutable ID across changed title slugs. Issue identity follows the browse key.

The [focused tests](../client/discovery.test.ts) reproduced a five-row HAPI preview followed by server pages of 17, 16 and 15 rows. Advancing by 20 on the first response skipped rows 26–40 after a split page. The client now uses the number of matches consumed by the cursor. A first window entirely removed by local checks retains its continuation. Other fixtures reverse probe arrival order and retry overlapping title and body requests, checking the exact ordered 72 unique destinations for each of pages and issues.

Run `bun --no-env-file test client/discovery.test.ts client/rank.test.ts src/scan.test.ts`. These are static synthetic fixtures. Independent offset requests can still shift across intervening edits. Reading through a split HAPI page can require a new walk from the start. The client provides no global score order across windows. R4-404 remains open for a server-side scoring contract, deterministic tie-breaker, unchanged phrase membership, hidden high scores and repeatable continuation under edits before advertising `_sort=_score`.

## R128 · Meeting and identifier search on generation 5

The shared client now recognizes meeting dates and space aliases, ranks recent minutes ahead of future agendas within the available results and highlights match passages. A familiar tracker key also looks for pages referring to that issue. An unfamiliar invariant such as `bld-7` stays a text search. The generation 5 adapter still reads narrative and comment text to produce snippets. A known key adds a page text query and meeting aliases broaden title search. Ranking works inside fetched windows, so it cannot establish a global order across every page.

On Woodear followed by stoke.exe.xyz, the coordinator navigated to each search in a 390 px Chromium page and timed navigation to the first visible result. A single sample per site includes page loading, browser state and network time.

| Query | Woodear ms | Public ms | Observed result on both |
| --- | ---: | ---: | --- |
| minutes | 280 | 552 | 20 pages, Dec 15 EHR minutes first |
| fhir-i minutes | 285 | 1,031 | 20 pages, Dec 7 and Nov 30 FHIR Infrastructure first |
| minutes December 10 2026 | 306 | 525 | 8 pages including compact and hyphenated dates |
| FHIR-53950 | 195 | 442 | Exact issue followed by meeting minutes |
| bld-7 | 306 | 533 | Text result, no invented tracker destination |

The generation 5 release passed 27 of 30 discovery tests, up from 20 on R127. The three outstanding tests expect the newer issue search parameter, server excerpts or comment projections. The separate generation 5 suite tests supported fallbacks and passed 55 checks across five files. Ordinary and mixed PostgreSQL fixtures exercised the native client and a client with the bounded-search header suppressed. No running HAPI comparison was performed here.

## R129 · Paging through edits

An independent offset request can silently skip a match that moves ahead of the last result. The [PostgreSQL test](../src/engine/search/discovery-continuation.test.ts) starts with five visible results and a newer hidden one. The first two visible results are A and B. If E moves to the front and C stops matching, the next live offset returns B and D. Deduplication removes B, but cannot recover E. Following the original cursor returns C and D, then E, at their original versions. A changed grant invalidates that cursor with HTTP 410.

**When a search becomes stable.** Quick search and the expanded view still fetch a bounded preview and reveal buffered results first. The first expansion that needs another server request opens an ordered search at the original starting position, including for a deep link. It rechecks both sources in a mixed result group even if the preview already exhausted one of them. It retains the order of destinations still present in the refreshed window, replaces titles and excerpts from the new response, and drops unconfirmed preview rows. An authored or local suggestion outside this window may return later. This transition can change the displayed list.

The client requests 40 matches per source, or 100 for an 80-title preview, and displays additional results in batches of 20. A group with title and body matches holds two independent cursors. A retry advances neither until both requests succeed. The two searches can see slightly different committed states. Each uses its own ordered IDs, versions and visibility checks. There is no common snapshot across resource types or global score ordering. Already buffered rows do not trigger another permission check until a server request. Expired searches offer a refresh. Browser history stores the position and repeats the search when returning.

The native directory response signals support with `x-stoke-cursor-excerpts: 1` alongside bounded search version 3 and the existing excerpt header. The server retains the excerpt query with each cursor and accounts for it against the existing capacity budget. Excerpts come from the pinned, authorized revision before field projection. Earlier servers retain their paging behavior.

**Cost.** A disposable PostgreSQL 16 test used 1,000 synthetic pages, each with about 4 KiB of narrative, all matching “review minutes”. A reader with public and private scopes bypassed the shared public hit caches. The timing includes reading and parsing one JSON response over loopback. After one warm-up, eleven single-reader samples alternated which search ran first.

| Page text request | Median | Response bytes |
| --- | ---: | ---: |
| Previous live offset 20, 21 matches | 19.8 ms | 12,722 |
| Open snapshot, 40 matches | 48.8 ms | 24,103 |
| Resume snapshot, 40 matches | 6.0 ms | 24,060 |

Opening the snapshot materializes the whole ordered match set. This additional work starts only after the preview. A broad imported query or many readers opening searches at once could cost substantially more. Measure those workloads and cursor capacity before drawing conclusions about throughput.

**Checks.** Run `bash scripts/engine-check.sh --focus src/engine/search/discovery-continuation.test.ts` and `bun --no-env-file test client/discovery.test.ts client/rank.test.ts src/scan.test.ts`. The HTTP fixture verifies exactly 109 visible destinations out of 110 for each of issues and pages, including changed access between preview and expansion, overlapping evidence and an edit after opening the cursors. The wide-title fixture also checks retry and 145 distinct destinations. A Chromium run against a disposable mixed workspace with 150 seeded pages exercised the paging checks from [quick and expanded discovery](../scripts/check-discovery.cjs) at 1366, 390 and 320 pixels. Both views retried the same cursor after HTTP 502 and refreshed from the beginning after HTTP 410. The [Back check](../scripts/check-discovery-back.cjs) restored focus and scroll after reflow, retried after HTTP 503 and cleared the replay after HTTP 403.

## R130 · Opening and continuing large page searches

Run `bash scripts/engine-discovery/continuation.sh` for a fresh synthetic run. It starts disposable PostgreSQL 16 with 2 CPUs, a 1 GiB memory limit, 128 MiB of shared buffers and fsync off. The Bun process runs on the host. The comparison used the same seeded database before and after the SQL planner change. The 31,397 Compositions span 41 spaces and 1,800 dates with many ties. They have repetitive narratives of roughly 1.3 KiB, preliminary and archived distractors and four restricted scopes in addition to public. This measures the native search path in isolation. Real title distributions, longer documents, competing resource types, writes, application routing and network delays need separate measurements.

**What changed.** Date-descending Composition snapshots with `_total=none` can reuse the dates in title and full-text indexes. A full snapshot needs the whole order. PostgreSQL can join candidates to current, visible resources instead of checking them in order one at a time. For negative category filters it can hash the visible excluded keys once. Bounded previews retain early termination. There are no schema, cache or quota changes.

**HTTP timings.** Each reader had public plus a different team scope. Each performed six searches, four for “minutes” and two for “terminology”. Each expansion opened title and narrative cursors concurrently, with 40 rows each and narrative excerpts. A bounded offset request for 21 rows at offset 20 alternated before and after opening. Four more pages per cursor had no duplicates and the overlap with the live control matched. Reusing the first continuation after changing the request grant and epoch returned 410 in all 60 cases. This simulates a changed authorization decision at the engine boundary. It excludes the cost of recalculating membership. Times include loopback and parsing JSON. The p95 is the maximum for samples under 20.

| Operation | n | Prior p50 / p95 ms | R130 p50 / p95 ms |
| --- | ---: | ---: | ---: |
| Minutes pair, one reader | 4 | 298 / 313 | 241 / 266 |
| Minutes pair, four readers | 16 | 880 / 1,436 | 611 / 926 |
| Terminology pair, four readers | 8 | 415 / 896 | 276 / 613 |
| Minutes, individual resumed page, four readers | 128 | 4.6 / 31 | 4.4 / 37 |
| Minutes, individual bounded offset control, four readers | 32 | 16 / 267 | 15 / 182 |
| Same minutes pair, 12 successive public actors | 12 | 284 / 314 | 214 / 231 |

The four-reader run took 6.21 s before and 4.11 s after. Minutes pairs in buckets ≤500, ≤1,000, >1,000 ms went from 0/10/6 to 0/16/0. Resumes in buckets ≤10, ≤25, ≤50, ≤100 ms went from 105/14/5/4 to 118/2/4/4. The end-of-wave Bun RSS sample went from 153 to 170 MiB. This includes both client and server, and gives no peak guarantee. Every attempt to resume a public cursor as a different actor returned 410.

**PostgreSQL evidence.** One `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` per minutes branch before each wave gave the following results. Shared block reads can hit the OS cache.

| Branch | Execution ms | Shared hits + reads | Final quicksort KiB |
| --- | ---: | ---: | ---: |
| Title before | 289.520 | 181,609 + 3,200 | 1,090 |
| Title after | 136.692 | 93,260 + 677 | 1,443 |
| Narrative before | 267.618 | 257,047 + 6,334 | 1,827 |
| Narrative after | 228.138 | 136,444 + 5,392 | 2,357 |

The number of `owner_terms` scans per candidate dropped from three to two across 11,481 title candidates and 17,221 narrative candidates. Both new plans built a single-batch 2,050 KiB hash of visible resources. This matters for selective searches. A larger mixed database might make a resource scan significantly more expensive.

**Other FHIR searches.** Four grants including a key-limited grant across 14 cases matched the general `_total=accurate` path for totals and projected first-page entries. Median ms across those four requests improved for an ID plus title (140→25), repeated title filters with alternatives (400→100) and negative status with text (309→261). Scoped titles (27→27), mixed predicates (331→327) and ascending date (284→283) changed little. Rare title (11→26), phrase (36→46), short title (150→161), literal percent (141→165) and scoped narrative (26→34) were slower. These small samples warrant tracking selective queries alongside broad ones. The focused PostgreSQL test also checks the complete order over multiple pages, repeated categories, tied dates and restricted keys.

**Capacity.** An independent pressure test repeatedly opened a mixed-scope narrative query matching 1,690 rows. Each consumed 1,691 units including its excerpt query. Open 296 returned 503 after 295 successful opens in both versions. A prior cursor still returned 40 rows and a new bounded preview returned 21. Bun RSS sampled at the end of the candidate test was 165 MiB. Expanding a search can exhaust capacity even with healthy query latency.

| Search | Title / narrative hits | Measured packed bytes | Pair cost including excerpt | Pairs fitting an otherwise empty process |
| --- | ---: | ---: | ---: | ---: |
| minutes | 11,294 / 16,940 | 90,416 / 134,504 | 1,759 | 284 |
| FHIR | 20,849 / 20,849 | 165,540 / 165,540 | 2,589 | 193 |
| terminology | 2,172 / 2,172 | 18,213 / 18,213 | 287 | 1,024 |
| clinical | 5,212 / 5,212 | 42,849 / 42,849 | 671 | 745 |

These are calculated ceilings using the measured hit vectors, 500,000 units and 2,048 slots. Below 2,048 hits, unpacked arrays cost one unit per row. Packed vectors cost one unit per 128 bytes rounded up. The discontinuity makes some smaller searches more expensive. With a two-minute idle lifetime, even 2.4 new minutes pairs per second or 1.7 FHIR pairs per second could fill an empty process before expiry. Other searches and resumed cursors reduce headroom. Keep quick search bounded and measure expansion rate, live costs, 503 responses and query diversity before considering reuse. The repeated public query is a control, with no evidence here that unrelated readers typically issue identical searches.

## R131 · Mid-sized search snapshots

The engine still fetches up to 2,048 hits per batch. It now packs ordered key and version pairs starting at 245 hits, whether a prepared SELECT or a PostgreSQL cursor returned the rows. This threshold is the first array length over the average slot allowance, floor(500,000 / 2,048) = 244. Smaller results keep inexpensive array slices. A packed result still costs one unit per 128 compressed bytes rounded up, plus the existing metadata charges. Public cache bounds, grant checks, per-reader snapshots, the expiry policy and both pool limits stay the same. Bounded previews bypass the scanner.

Run `bash scripts/engine-discovery/continuation.sh --packing` for the small fixture. It creates 2,049 synthetic pages on disposable PostgreSQL 16 with two CPUs and a 1 GiB memory limit. Four different full-text terms control the number of matches. Every search includes a 40-row projection and an excerpt query. Public plus team access bypasses public result sharing. For each size a fresh engine opens sequential searches against one database until the calculated capacity. The next search must return 503. Sixty replays must still give the exact second page, another actor and a changed epoch must get 410, and a bounded preview must still succeed.

Array mode is a storage control below 2,048 hits. It reproduces the old weight using a direct SELECT. To reproduce the old scanner timings, set `packFrom = chunkSize` in a scratch copy of [hits.ts](../src/engine/search/hits.ts) and run the same command. Use the packed engine mode there to retain the same database fetch strategy. The 2,048-hit case already used compression before R131.

**CPU tradeoff.** In a separate 100-iteration loop with 1,690 imported-style synthetic keys, appending the array to a new packed vector took 0.2 ms median and 0.4 ms p95. Reading 40 hits took 0.3 ms median and 0.6 ms p95. Inflation parses one whole chunk even for a short page. A normal unbounded request that fits on a single large page also pays this cost. At 512, 1,690, 2,047 and 2,048 hits the compressed payloads were 3,818, 12,744, 15,500 and 15,507 bytes respectively. Less compressible keys can still hit the byte budget before all slots fill. Each engine retains its existing workload-dependent limit on concurrent searches.

**Measured results.** The following timings use the scanner in both arms, on fresh identical fixtures. Times are p50 / p95 in milliseconds for direct engine calls. Opening excludes the first warm-up request. The baseline ran separately with the original cutoff. The 2,048 case checks the unchanged path.

| Hits | Units before → after | Live snapshots before → after | Open before | Open after | Resume before | Resume after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 512 | 513 → 31 | 974 → 2,048 | 9.4 / 13.5 | 9.9 / 13.2 | 3.2 / 3.8 | 2.4 / 3.7 |
| 1,690 | 1,691 → 101 | 295 → 2,048 | 15.9 / 17.6 | 13.1 / 18.9 | 3.3 / 3.9 | 3.6 / 4.5 |
| 2,047 | 2,048 → 123 | 244 → 2,048 | 15.0 / 19.3 | 15.6 / 20.6 | 3.3 / 3.9 | 2.8 / 4.0 |
| 2,048 | 123 | 2,048 | — | 13.5 / 20.4 | — | 3.0 / 3.9 |

All capacity and replay checks passed. Bun RSS sampled after GC at the end of each scanner case ranged from 169–208 MiB before and 153–185 MiB after. Process reuse and allocator history affect RSS. The evidence supports higher capacity with modest added CPU, including a 1.3 ms increase in opening p95 at 1,690 and 2,047 hits. These serial measurements do not establish concurrent throughput. Large searches already packed under R130 retain their existing limits.

The coordinator repeated the serial run on the integrated candidate. The same three cases reached 2,048 retained searches from 974, 295 and 244. Opening p95 moved from 12.2 to 13.5 ms, 16.6 to 19.3 ms and 18.1 to 20.3 ms respectively. At 2,048 hits the packed path opened in 20.7 ms p95. These counts measure retained result lists. Use the mixed workload to assess simultaneous users.
