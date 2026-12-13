# A week with Stoke

The acceptance question for each journey is whether an experienced HL7 participant would choose Stoke to do the job again. Use real imported work where available. Run write tests on disposable data. The current target is the local demo and its tailnet address.

## Delivery order

Spend roughly 45% of the effort on everyday use, 30% on content and integration and 25% on the platform. A feature is ready when the person can finish the task, a second person can see the result, and an authorized agent can discover the same evidence or operation.

| Person and job | First delivery | What to prove next |
| --- | --- | --- |
| Specification author investigating feedback | Follow a specification or artifact from an issue to its full query. Find the page passages that mention an issue. | Resolve canonical URLs, versions and element paths against authoritative packages before claiming exact specification coverage. |
| Co-chair preparing a call | Move through filtered issues with the keyboard. Check prior minutes and dispositions without losing place. | Prepare a draft from the previous meeting, carry unresolved actions and an agenda query, then record a decision with a link back to its evidence. |
| Scribe and participant | Protect unsaved minutes across interruptions and concurrent tabs. Check the mobile reader and controls. | Exercise rich clipboard input, table operations, attachment upload, presence and recovery with several people on a week-long document. |
| FMG member reviewing an IG | Follow a submitted revision through its linked issue, vote and follow-up. | Verify a revision change during review leaves the original evidence intact. Test membership turnover, dates and missing historical votes. |
| Connectathon lead | Navigate the event tree to a track, sign up and publish a report where it belongs. | Test the imported track pages on phones. Recover attachments and links from approved sources and report remaining gaps. |
| External agent | Discover definitions, issue context, permissions and operations from the same sources as the UI. | Execute the chair's journey with a scoped token. Prove rejection outside scope, recovery after a lost reply and visible attribution. |

## Release checks

1. **Everyday use.** Check the browser at phone, tablet and desktop widths in both themes. Measure input and keyboard interaction separately from network completion. Keep active controls stable as content loads. Include empty, denied, slow and failed requests.
2. **Content.** Run [import verification](workspace-build.md) with the approved scope. Audit unresolved references, lost tables, identities, attachment bytes and revision coverage. Preserve uncertainty. A page mentioning an issue does not establish a vote, and a published change does not establish implementation.
3. **Agent parity.** Run [guide checks](agent-pivots.md#verification). Compare a representative UI action with its FHIR request, resource history and Provenance. Include a stale version, a revoked grant and a dry run.
4. **Reliability.** Use the [WGM workload](wgm-traffic.md) with readers following every discussed issue, concurrent editors, background search and quarter changes. Record latency distributions, dropped connections, errors and final-state checks. Rehearse [draft recovery](editor-recovery.md), HAPI upgrades and restoration of Postgres with matching [attachment bytes](binary-storage.md) on isolated copies.
5. **Platform.** Generate the conformance reference from the deployed definitions. Check dependency resolution, test representative resources against profiles and compare installed operations with documentation. Verify analytics projections on a clean snapshot. Keep the [security boundaries](security-model.md) explicit before considering real identities or private content.

Record current behavior in the relevant guide. Keep individual timings, screenshots and experiment logs in the test output. Use Git history for completed implementation details.
