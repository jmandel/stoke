# Replaying reviewed Jira and Confluence attributions

The Community builder runs this check automatically during an audited build with the original Confluence Practitioner inventory. The private manifest records the results in `pairedAccounts`. A missing field means this audit did not run. Zero groups means there were no approved Jira–Confluence pairs.

The standalone paired audit needs an existing, private Community build made with `--audit` and its matching inputs. It resolves the sibling `inputs/` directory from the supplied `runs/<name>` path. Keep a frozen release together with the input policy it used. All trial decisions go to a deserialized copy of that policy in memory. No application server or PostgreSQL is involved.

The first command prints a fingerprint and counts. Repeat with the reviewed fingerprint as the second argument. The second command below pins the private sites-121 baseline. For another baseline use its own reviewed fingerprint.

```sh
RUN="$PRIVATE/runs/sites-121"
bun --no-env-file --smol scripts/community-pairs.ts "$RUN"
bun --no-env-file --smol scripts/community-pairs.ts "$RUN" ca04fa39a57e2a2bc73a9f9abb5ffb54edc44518fe224a43da013af4bd01530e
bun --no-env-file test scripts/community-pairs.test.ts scripts/community-aliases.test.ts
```

The fingerprint covers the manifest and the exact bindings, resolved, held, pending and event-actor packets. The command verifies the manifest hashes of the bindings and the consumed inputs. These are `people.json`, `policy.sqlite`, `community.db`, `public-heads.ndjson` and `confluence-practitioners.ndjson`. For a refreshed build it uses the run's `community.db`. A changed input or stale fingerprint fails the run. Keep the SQLite inputs closed and free of pending journal files. No extra witness file or hand-authored case list is needed.

## Real records

The selected groups have at least one reviewed Jira account key and one reviewed Confluence key on the same Practitioner. Each public Composition author reference is traced through the original imported Practitioner identifier to a keyed Confluence user. The Jira sample uses the existing per-account event examples from the build's raw author audit. It retrieves those issues by key, checks restrictions, regenerates supplemental Provenance, and checks the exact event ID, account and author. Mention counts come from parsing the selected issue descriptions and comments. The audit reads the build's raw attribution results and does not independently scan the original compressed Jira pages.

On sites-121, the audit read 8,546 public Composition author references for 73 wiki accounts, 135 historical events for 51 Jira accounts across 103 issues, and 29 parsed mentions. The sample includes 130 field changes and five moves. Counts describe this sample once across all verification passes.

## Simulated corrections

The check exercises all 85 account pairs, including 12 wiki accounts without a matching public page credit and 34 Jira accounts without a sampled event. It splits the Jira keys to temporary namesakes, then rejoins them. It checks every unaffected binding, including separate directory and leadership links. All 507 original bindings must be restored. A stale batch must roll back and a changed handle must block its source without disturbing its peers. This verifies importer reversibility. It does not execute an identity-steward operation, write FHIR history, grant access or change a live account.
