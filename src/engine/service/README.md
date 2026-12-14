# Scoped issue service

The [standalone client](../../../scripts/engine-agent.ts) takes a local FHIR base, a Task path and a single-issue credential from the [workspace harness](../../../scripts/engine-mixed.ts). It uses HTTP and the published FHIR contracts. Run the synthetic journey with `bash scripts/engine-check.sh --workspace --mixed`. Add `--browser --wiki --workbench` with Playwright and Chromium installed to observe the decision and membership revocation in an open tab.

## Make a decision

1. Send the token in the Authorization header as a bearer credential. Read `GET /fhir/metadata`. Each Task operation references an OperationDefinition in the CapabilityStatement by fragment ID. Match the fragment to `contained[].id` to inspect parameters and effects. Use the issue prompt to select the action code.
2. Read `GET /fhir/Task/<id>` and keep its ETag. Check the issue and current state. An issue credential can read public information and the delegated issue with eligible child comments and responses. It grants no direct access to a private tracker or sibling issues.
3. Request `GET /fhir/Task/<id>/$populate?transition=resolve-change` for a change-required decision. The returned Parameters carries the Questionnaire, initial QuestionnaireResponse and any applicable previous note. The engine resolves the Task, form, prior answers and current permission in one database snapshot. Use link IDs from this form, preserve its versioned canonical and set the response status to completed.
4. POST Parameters with `transition` as valueCode and `questionnaireResponse` as resource to `Task/<id>/$validate-transition`. Supply If-Match from step 2. Inspect the OperationOutcome for errors and item expressions. The engine rolls the transaction back, including its event records. A preview reserves no version.
5. POST the same body and If-Match to `Task/<id>/$transition` with a fresh Idempotency-Key for this decision. Reuse that key and identical request after an ambiguous response. The receipt binds the actor, device, scope and action. The engine checks current access before replay. On 412, fetch the issue and form again and reconsider the decision.

The example supplies a synthetic recorded vote. It does not infer votes or choose a disposition. A restricted tracker can select shared workflow definitions internally. The current delegated fixture uses public forms, workflow, field set and workgroup context. Private forms and collaboration require further qualification.

## Host integration

Construct `new ScopedService(db, base, pepper, files?)` and pass Requests to `handle`. The optional second argument to handle is a Practitioner reference authenticated by the host. Bearer grants take precedence. The local rehearsal offers a simulated identity picker. Keep it isolated from sensitive data.

The host stores token Basics and Devices in the authority scope. Keep the pepper with the host and never reassign a token ID to another issue. For durable notifications, install the [event migration](../events/), register a Task consumer with the token's Basic reference as actor and call `service.deliver(id, send)`. The worker checks the grant and exact target before sending an ID-only notification. No bearer secret is persisted with the consumer.

The [HTTP tests](index.test.ts) cover preview, validation failures, stale versions, receipt replay, credential revocation and queued delivery. The deployed site still uses HAPI.
