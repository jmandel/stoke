# Scoped issue service

The [HTTP journey](index.test.ts) runs a loopback Bun server against a mixed public and restricted PostgreSQL fixture. Run it with `bash scripts/engine-check.sh`. The separate stock UI rehearsal uses public fixtures only.

Construct `new ScopedService(db, base, pepper, files?)` and pass Requests to `handle`. This adapter accepts anonymous reads and Stoke issue-scoped bearer tokens. A trusted loader places token Basic resources under the reserved authority scope and retains their matching Practitioner and active Device. The pepper stays with the host. Never reuse a token ID or change the task it denotes. This service has no impersonation header, token-management routes or direct resource writes.

- Read `GET /fhir/metadata` and `GET /fhir/Task/<id>`. Save the returned ETag.
- Submit `POST /fhir/Task/<id>/$transition` with that ETag in If-Match and a stable Idempotency-Key. The body is FHIR JSON Parameters with a transition valueCode and a questionnaireResponse resource. Use the real workflow's completed response. The test constructs this request from the [decision fixtures](../decisions/).
- Retry an ambiguous response with the same key and payload. The receipt binds the request to the authenticated practitioner, device, scope and action. The service rechecks credentials and current visibility first. A replay returns the original Task revision.
- For durable notifications, install the [event migration](../events/), register a Task consumer whose actor is the token's Basic reference, and call `service.deliver(id, send)`. The worker checks the current grant and exact target before sending an ID-only notification. No bearer secret is persisted with the consumer.

The demonstration trusts imported scope assignments and the host's consumer registrations. It supports one issue per token. Public data remains readable. Private delegation covers the selected Task and eligible child responses and comments. This adapter has no public endpoint in the deployed site.
