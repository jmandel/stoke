# Security model

This is the detailed permission reference for the [workspace architecture](workspace-architecture.md). The demo permits identity selection and public reads. GitHub sign-in alone leaves both in place. Treat all recorded identities as simulation data.

## Layers

| Layer | What it does | Where |
|---|---|---|
| 1. Network | Public clients reach HAPI through Bun. Trusted local processes can access HAPI directly. | `deploy/` |
| 2. Identity (open, pluggable) | One function, `principal(req)`, decides who a request acts as. | `server.ts` |
| 3. Token scope | A token write must stay inside the token's scope. | `src/agent/server.ts` |
| 4. Write rules | Per-type rules on who may create, change or delete what. | `server.ts` (`RULES`) |
| 5. Stamping and Provenance | Bun stamps the resolved identity. In the demo, the caller can choose that identity. | `server.ts`, `src/agent/server.ts` |
| 6. Reads | Reads are open to everyone (images are served by the proxy with safe headers). | `server.ts`, `src/binary/server.ts` |

## 1. Network

- Keep HAPI off the public network. Bun enforces the rules below for application clients.
- Some writes go straight to HAPI from the server and never through `/fhir`:
  - creating and revoking agent tokens and their Devices
  - GitHub account upserts
  - the seed scripts

## 2. Identity

`principal(req)` returns `{ practitioner?, method, tokenId?, scope? }`. `method` is one of:

| Method | How it's established | Strength |
|---|---|---|
| `token` | `Authorization: Bearer jft_<id>.<secret>`. The request acts as the token's owner, within its scope. | Verified |
| `github` | A signed GitHub session cookie, when GitHub sign-in is configured. | Verified |
| `picked` | `X-Stoke-Acting-As: <Practitioner id>`. Anyone may act as any existing account. | A claim |
| `import` | `Authorization: Bearer stoke-import.<STOKE_IMPORT_SECRET>` with `X-Stoke-Acting-As` (the person who made a change elsewhere, a mirrored account included) and optionally `X-Stoke-Time`. Exists only when the server has `STOKE_IMPORT_SECRET`. | Server credential |

- Without any of these the request is anonymous. Anonymous callers can submit completed public forms and register temporary browser subscriptions.
- A header naming no account is refused (401); it doesn't fall back to anonymous. A bad token is refused too.
- Everything below this layer uses only this object. Token minting (`/auth/agent-tokens`) uses the same resolver:
  - A token can never mint or manage tokens.
  - With GitHub sign-in configured, only a GitHub-signed-in user can, and only for themselves.

### Importing history

The import credential replays another system's history (HL7 Jira) as if it had happened in Stoke: each change made by the person who made it, at the time they made it (`scripts/mirror-jira.ts` replay mode). Only this principal may:
- write a past time: `X-Stoke-Time` sets `Provenance.recorded`, the record's `authored`, the Task's `lastModified` (and `authoredOn` on a create) and a comment's `sent`;
- give a new issue its key and id on `$create` (`key`, `id`: FHIR-123 stays FHIR-123; the tracker's counter moves past it);
- create or change a tracker with a `source`, and the workflows, field sets and forms that have one.

Everything else runs as for the person named: the write rules, the workflow's transitions and who may make them. Its Provenance records the auth method `import`. Anyone else sending `X-Stoke-Time`, or a `key`/`id` on `$create`, is refused (403), agent tokens included; a wrong secret is refused (401). The secret is a server environment variable, like `SESSION_SECRET`; it is never minted through the app. Bulk mode writes HAPI directly instead, as the other admin scripts do.

## 3. Tokens and scope

**Secrets**
- A secret is 256 bits from `randomBytes(32)`.
- Only `HMAC-SHA256(secret)`, keyed with `SESSION_SECRET` (the pepper), is stored, in the token's `Basic`. The comparison is constant-time.
- In production without `SESSION_SECRET`, tokens are refused (503).

**Transport**
- Tokens travel only in the `Authorization` header.
- Any URL containing `jft_` or `access_token=` is refused (400).
- Tokens are never logged.

**Expiry and revocation**
- Both are checked on every request, reads included.
- Token records are cached for at most 30 s, and revoking a token drops it from the cache.

**Scope**
- Checked for every entry of a transaction, before the type's write rule runs.
- Side effects run inside the rule, after the triggering write passed the scope check:
  - closing a form request
  - creating an issue from a form
- Side effects are attributed to the same principal.
- An agent PUT that changes an existing resource must carry `If-Match` (otherwise 428). A PUT that creates one (a page's first draft, at its fixed id) has no version to name.

| Scope | What the token may write |
|---|---|
| `form:<url>` | Create and amend its own responses to that form |
| `issue:<Task id>` | Update that Task, and post and edit its own comments on it |
| `space:<Group id>` | What the account may write, limited to resources in the space: its Tasks, comments on them, sprints, forms and their responses, its wiki pages and their drafts (and publishing them), and issue creates in the space (the proxy bumps the tracker's counter itself) |
| `account` | Everything the account may write |

## 4. Write rules

See `docs/fhir-design.md`, "Architecture", and the comment block above `interface Write` in `server.ts`.
- Only the types in `RULES` can be written. Each write addresses one resource by id; conditional or bulk URLs aren't accepted. Each type's rule decides ownership.
- **PATCH** (JSON Patch with `test`, FHIRPath Patch; single or as transaction entries) never reaches HAPI as a patch. The proxy reads the current version, applies the patch itself (`src/patch.ts`) and treats the result as a `PUT` of that version: the type's rule, token scope, stamping and Provenance all run on the computed result. So a patch can't do anything the equivalent PUT couldn't: re-attributing a comment, moving an issue out of a space-scoped token's space, or changing a space's settings are all refused. The result is written with `If-Match` on the version read; a race re-reads and re-applies (bounded). A failed `test` is 409 with the path in `OperationOutcome.issue.expression`. Patches to Provenance, Device, agent-token Basics, Practitioner and any type outside `RULES` are refused like any other write. Conditional and bulk PATCH (a query URL, or no id) are refused.
- **Restore** (`PUT Type/id` with `X-Stoke-Restore-From: <n>`, no body) writes version n again under the same rules, stamped with the current actor.

**Issues and trackers** (rules in `server.ts`, checks in `scripts/test-proxy.ts` "App writes" and "Refused")
- Issues are created only by their workflow's Create transition (`POST Task/$create`); a plain `POST Task` is refused. Issue keys are minted by the proxy only (the importer excepted, above), and the proxy bumps the tracker's counter under `If-Match` in the same transaction. Nobody else writes a counter: a tracker PUT or PATCH that changes it, its key or its source is refused.
- An issue's state, `Task.status`, resolution, resolved time and the workflow's locked fields change only through `POST Task/<id>/$transition` (docs/workflows.md): a PUT, PATCH, restore or transaction entry that changes them is refused (403). The transition is checked against the workflow (allowed from the current state, 409 otherwise), who may make it (`anyone`, `members` or `leads` of the issue's space, 403 otherwise) and its form (every answer to a shown item, required items, choices; 422), and is written with its record and a Provenance in one transaction. A transition's record (a QuestionnaireResponse with `transition-record`) is written only by the proxy and never changed; deleting the issue deletes it.
- An agent token makes transitions as its owner, inside its scope, judged on the Task write.
- Workflows, field sets and transition forms: any account may create them or change a native one; a mirrored one (with a source) only the importer; one in use can't be deleted; a change that removes states issues are in needs `$update-workflow` with a mapping, which moves those issues in the same transaction.
- An issue's tracker and key never change; its space may (any account, as for other issue fields), but only to an existing space, and a `space:` token can't move an issue out of its space (judged on the result).
- A mirrored tracker (one with a `source`) is an ordinary tracker: its issues are made, transitioned, edited and discussed in Stoke under the same rules; its source is provenance and the refresh's key. There is no read-only flag.
- State, resolution and type must be the workflow's, fields the field set's, and `Task.status` must match the state, so a client can't put an issue into a state its workflow doesn't have.
- Spaces may change only their members and the list of trackers they use (each a tracker Basic).

**Wiki pages** (`Composition`, rules in `server.ts`, checks in `scripts/test-proxy.ts` "Wiki pages")
- Any account may create a page or template in an existing space and write a page's draft (`Composition/<page id>-draft`, `draft-of` → the page, same space, type and category). A published page is changed only by `POST Composition/<id>/$publish` (If-Match: the draft's version), which the proxy builds itself from the draft (the draft is kept); its Provenance credits the publisher and everyone in the draft's Provenance since the page's previous version; a client PUT or PATCH of a published page is refused, so the published version always came through a draft and a named publisher.
- `subject` (the space), `type`, `category` and `draft-of` never change; the home-page category can't be set through `/fhir`.
- `author`, `attester`, `date` and the narrative are stamped; a body naming anyone who did not write the page or draft as author or attester is refused.
- `parent-page` must be a page of the same space, without cycles; a page with child pages can't be deleted.
- Publishing a track's home page may rewrite its participation form (the only write to a connectathon form allowed, made by the proxy).

**Fail closed**
- An error in identity resolution refuses the request (503).
- An error in scope or rule evaluation refuses the write (500, nothing saved).
- Unknown types and interactions are refused.
- Malformed JSON gets 400, and a body over 2 MB gets 413 (about 7 MB for an image upload). Bodies held in memory at once, all requests together, are capped (64 MB, `STOKE_BODY_BUDGET`); a request past it gets 503 with `Retry-After` before its body is read further. The budget covers every request with a body that the proxy reads, including `$process-message` (presence and co-editing) and Subscription writes, which the live router reads under the same budget. Each body's share is held until its answer is sent. Those requests keep their own smaller caps: 512 kB per message and 50 kB per Subscription, counted while the body is read, so a body without a `Content-Length` is cut off too. A presence message is then held to 16 kB.

## 5. Stamping and Provenance

- The proxy overwrites authorship fields with the principal:
  - Task modified-by
  - `Communication.sender` and `sent`
  - a saved filter's author
  - a form's owner and publisher
  - a response's author and `authored`
- Every create or update gets a `Provenance` in the same transaction (a PATCH's also records the patch document; a restore's names the version restored):
  - The author agent (the user, or "Anonymous") carries an `auth-method` extension: `picked`, `github`, `token` or `anonymous`. The audit trail is honest that a picked identity is a claim.
  - A token write adds the token's `Device` as performer, `onBehalfOf` the user.
  - Tasks, comments and responses written with a token also carry `agent-via` → the Device. The proxy strips that stamp from any other write.
- Clients can never write these through `/fhir`:
  - `Provenance`
  - `Device`
  - `Basic` records with code `agent-token`

## 5b. Subscriptions and streams

Rules in `src/live/server/subscriptions.ts`; checks in `scripts/test-proxy.ts` ("Subscriptions").
- **One at a time.** `POST Subscription`, `PUT` / `DELETE Subscription/<id>`. Not in transactions; no conditional or bulk URLs.
- **Where they live.** Browser tabs' (sse, no agent token) are held in the proxy's memory; rest-hook ones and every agent token's are stored in HAPI (docs/realtime-design.md, "As built (load)"). Every rule below applies to both, and both are readable by anyone, as before.
- **Owner.** The proxy stamps `subscription-owner` (the principal, or "Anonymous"). A body naming another owner, or carrying the server's token or client stamps, is refused (403). Only the owner may change, delete or stream a Subscription, or ask its `$status` / `$events`.
- **Token scope.** A token's Subscriptions stay inside its scope (issue: that Task's object-activity or comments; form: that form's responses; space: topics filtered to the space). The token is recorded on the Subscription; streams with a revoked token get 401, and a rest-hook stops (status off) at its next delivery.
- **Caps.** 40 live Subscriptions per account (a browser tab uses three: space, object, presence). Without an account: sse only, no write-only topics (doc-update), 1,500 per client address (a keyed hash of the address is stored), at most 3,000 on the server in all, and `end` at most 15 minutes ahead.
  - **Why the per-address cap is high.** Without an account the only thing to count against is the client address, and a whole venue behind one NAT shares one. A low cap (it was 9, three tabs) left most of a room without live updates, and their 7 s polling cost the server more than streams would (load test, Dec 2026). Anyone can create accounts, so a low cap never stopped a determined client either. The per-address cap is therefore only a fairness bound (half the server-wide total); memory is bounded by the 3,000 total (about 2 kB each, in memory) and slow streams by the stream backpressure below. `ANON_SUBSCRIPTIONS_PER_ADDRESS` overrides it.
- **rest-hook.** `channel.header` values are stored encrypted (AES-256-GCM keyed from SESSION_SECRET), since Subscriptions are readable by anyone; `channel.endpoint` is public, so secrets belong in a header. HTTPS only (plain http only to loopback outside production; private and loopback addresses refused in production). A handshake must be answered with 2xx on create or re-activation, or nothing is stored. After 6 failed deliveries in a row the Subscription is suspended (status error). The endpoint's name is resolved and every address it resolves to must be public, when the Subscription is stored and again before each delivery (`src/live/server/publicAddress.ts`); redirects are not followed.
- **Accepted risk: DNS rebinding of a rest-hook endpoint.** A name can resolve to a public address at the check and to an internal one when the delivery connects a moment later. This is accepted without further code: in production endpoints must be `https`, and the delivery validates the certificate against the endpoint's name, so an internal service reached this way would have to present a valid certificate for the attacker's name. The TLS handshake fails before any request line, header or body is sent. What is left is a blind connection attempt (whether a TLS port answers), at most once per delivery and stopped after 6 failures. Pinning the checked address for the connection would close the gap, and is the fix if plain `http` endpoints are ever allowed in production.
- **Streams.** `GET /fhir/$stream` follows read visibility (reads are open) but only streams the caller's own Subscriptions, at most 5 per connection. EventSource clients use a single-use binding token that expires after 60 s. A token in the URL is refused like everywhere else. A stream whose client stops reading is closed once 24 MB wait for it (or 200 MB across all streams); the client reconnects with `Last-Event-ID` and is replayed what it missed, or told of the gap.
- **No Provenance.** Subscriptions are listener state, not workspace data, and their changes are not events.
- **HAPI's own subscription delivery must stay off** (`hapi.fhir.subscription.resthook_enabled` unset, the default). The stored Subscriptions are `active`, so HAPI would otherwise deliver rest-hooks itself, bypassing these rules.

## 5c. Presence

Rules in `src/live/server/presence.ts`; checks in `scripts/test-proxy.ts` ("Presence").
- **`POST /fhir/$process-message`** takes presence messages only (a message Bundle whose MessageHeader event is from `CodeSystem/presence`); nothing is forwarded to HAPI or stored. The message is published on the presence topic and kept in an in-memory replay buffer.
- **Who.** An account (picked or GitHub) or an agent token may send; anonymous requests get 401 (they may still subscribe to presence and see it). The proxy stamps `who`, `via` (the token's Device), `space`, `MessageHeader.sender` and the timestamp; values sent for them are replaced, so presence cannot be forged.
- **Subject.** Must be an existing Task, Group, Questionnaire, QuestionnaireResponse, Composition or Basic. A token's scope must cover it: `issue:<id>` that Task; `space:<Group id>` the Group and anything in its space; `form:<url>` that form and its responses; `account` anything (else 403).
- **Shape and size.** Exactly a MessageHeader and a Parameters entry (urn:uuid fullUrl, the header's focus); only the known parameters; session 8–64 safe characters; ttl 5–300 s; section ≤ 200 characters; at most 16 kB (413).
- **Rate and memory.** 30 messages at once per account or token, then one every 2 s (429). At most 50 buffered entries per person and 20,000 in all (oldest dropped). A `left` only removes the sender's own (who, session) entry.

## 5d. Co-editing

Rules in `src/live/server/docs.ts` and `mayWriteDoc` in `server.ts`; checks in `scripts/test-proxy.ts` ("Co-editing").
- **`POST /fhir/$process-message`** with a message whose MessageHeader event is from `CodeSystem/doc` (`join`, `update`, `awareness`, `checkpoint`). Nothing is forwarded to HAPI; the session's Yjs state lives in memory only.
- **Who.** An account or agent token that may write the doc's resource: the proxy runs the same checks as a PUT of the page's draft (write rules and token scope, nothing written); allowed answers are cached for 30 s. Anonymous: 401. Only wiki page drafts (`Composition/<page id>-draft`) are docs so far.
- **Stamping.** `who`, `via` and `MessageHeader.sender` are stamped on every message fanned out; the name in an awareness state (the label on a cursor) is replaced with the sender's name, so a cursor cannot be labelled as someone else.
- **Shape and size.** Exactly a MessageHeader and a Parameters entry; only the known parameters; updates must be valid Yjs updates (a malformed one is refused before it reaches anyone); an awareness update carries exactly one client; at most 512 kB per message, 2 MB of state per doc, 300 docs at once. An update from another lineage, or with no session, is 409 (join first).
- **Rate.** A typing allowance per account or token, separate from presence's: 200 at once, then 25 a second (429).
- **Saves.** Only through the normal draft PUT (If-Match, rules, Provenance). `X-Stoke-Doc-Lineage` on that PUT is stamped on the draft as extension `co-edit-lineage`; the extension is removed from every other write and the header is refused on anything but a PUT. Co-editors who sent updates are added to the draft's `author[]` and named in that save's Provenance.

## 5e. Images

Rules in `src/binary/server.ts`; sweeper in `src/binary/sweep.ts`; checks in `scripts/test-proxy.ts` ("Images").
- **Create.** `POST /fhir/Binary` only, one at a time: not in a transaction, no conditional create, no `PUT` to a new id, no query on the URL. A FHIR JSON body only (raw bytes: 415). Needs an account (401 without); a token's scope must cover the image's `securityContext`: `issue:` that Task or a comment on it, `space:` a resource in the space, `account` anything; a `form:` token can't upload (403).
- **Type.** `contentType` image/png, image/jpeg, image/gif or image/webp; no SVG. The decoded bytes' magic numbers must match the declared type (415 otherwise).
- **Size.** At most 5 MB decoded (413). The raw body is capped before it is parsed (about 7 MB for `POST Binary`, 2 MB for everything else), counted while it is read.
- **What it belongs to.** `securityContext` must be an existing Composition (a page, not a draft), Task, Communication, Group, Questionnaire, QuestionnaireResponse or Basic (not an agent-token record). The stored Binary is rebuilt from `contentType`, `securityContext` and `data`; anything else in the body is dropped. The answer leaves out `data`.
- **Immutable.** `PUT` and `PATCH` are refused (403). `DELETE` only by the uploader (the author of the upload's Provenance), within a day of the upload (undo), and the deleted image is expunged (its bytes leave the database); after that only the sweeper deletes images.
- **Rate.** Anyone may act as any account, so the per-account limit alone can be multiplied; uploads are limited three ways, all checked before the body is read (`uploadLimits` in `src/binary/server.ts`):
  - per token (or per account): 30 at once, then one every 6 s;
  - per client address (the socket, or `X-Forwarded-For` from the local reverse proxy): 30 at once, then one every 6 s (`STOKE_UPLOAD_IP_BURST`, `STOKE_UPLOAD_IP_EVERY_S`);
  - site-wide, everyone together: 60 uploads a minute (`STOKE_UPLOAD_SITE_PER_MINUTE`) and 300 MB of upload bodies an hour (`STOKE_UPLOAD_SITE_MB_PER_HOUR`). The bytes limit is charged the declared `Content-Length` (or the largest upload body, about 7 MB, when none is declared) and corrected to the bytes actually read; refused bodies count too.

  Over any limit the answer is 429 with `Retry-After` and an OperationOutcome naming the limit. An upload takes from the limits only when all of them have room. A site-wide refusal is logged (`image uploads: site-wide limit reached …`, with the account and address, at most once a minute with a count of the others), so floods show up in the logs. The site-wide limits are a backstop: a flood can lock out everyone's uploads for a while, but it cannot fill the disk or the memory.
- **Provenance.** As for every create.
- **Serving.** `GET` / `HEAD /fhir/Binary/<id>` (or `/_history/<v>`) without a FHIR `Accept` or `_format` is answered by the proxy, not HAPI: the decoded bytes with the stored type (only if it is an accepted image type and the bytes match; otherwise `application/octet-stream` as an attachment), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; img-src 'self' data:; sandbox`, `Content-Disposition: inline` and `Cache-Control: public, max-age=31536000, immutable`. With `Accept: application/fhir+json` the Binary resource is read as usual. HAPI's `$binary-access-read` / `$binary-access-write` are refused at the proxy. Any other answer from HAPI that is not FHIR JSON/XML or HTML (a Binary read by a path the proxy does not recognise as one, such as `/fhir//Binary/<id>` or `?_format=image/png`) leaves only as `application/octet-stream`, `Content-Disposition: attachment`, with `nosniff` and a `sandbox` CSP; every proxied answer carries `nosniff`.
- **Sweeper.** Hourly (off with `STOKE_BINARY_SWEEP=off`): Binaries last updated more than a day ago that no current version of a workspace resource mentions (`/fhir/Binary/<id>` anywhere in any Task, Communication, Composition including drafts, Questionnaire, QuestionnaireResponse, Group or Basic) are deleted with their Provenance and expunged. A failed read, or a scan longer than 10,000 pages, stops the sweep with nothing deleted; each deletion is logged. Right before each delete the sweeper checks again: it searches the same types for resources last updated since the scan began (`_lastUpdated=ge…`, with a 10-minute margin for clock differences) and looks for `/fhir/Binary/<id>` in them. HAPI has no full-text search here (`_content` and `_text` answer HAPI-1192), and the link is Markdown text rather than a FHIR reference, so `_lastUpdated` is the search that works. An image pasted while the sweep ran is kept. If this re-check fails, the image is kept too (logged). Old versions of pages may lose their images.
- **Live events.** Binary changes are not events (`SILENT_TYPES`), and the backstop poll skips them.

## 5f. Page building blocks

- **Derived extensions.** `page-property`, `action-item`, `issue-link` (on Composition) and `page-mention` are rebuilt from the Markdown by the proxy on every page and draft write (`src/blocks/stamp.ts`); whatever a client sends for them is replaced. They are stamped inside the same write, so the Composition rule, token scope and Provenance cover them.
- **Live lists run as the viewer.** In the browser through the viewer's own reads; in `$render` through the proxy's read path (the read cache), anonymous or not. Reads are open, so a list exposes nothing a search could not. Cost is bounded per page view: at most 12 lists and 20 transclusions run, at most 200 rows per list (pages are read with `_elements`), `people` at most 2,000 accounts, and a `responses` list must name a form, an author or a space. A list costs one search, plus the name lookups the page has not stored.
- **Rendering is sanitised.** Prose goes through the same `marked` + DOMPurify path as everything else; cells, properties and transcluded text are text nodes or that same path. No HTML or script from a page is executed; `[[…]]` and callouts produce fixed markup.
- **`$tick` and `$rename` are writes like any other.** An account is required (401 without), token scope applies (`agents.checkScope` on each write), the Composition rule runs (a published page may change through these operations only in the line or label they name: the write carries `editing`, which the rule accepts like `publishing`), and each version gets a Provenance with the acting user (and the token's Device when written via an agent) and a `reason` saying what changed. `$rename` is one transaction across all pages it changes.

## 6. Reads

- Reads are open, as they always were, including `$validate`.
- The token records are readable. They hold only a keyed hash, which is useless without the server's pepper.

## Tests

`scripts/test-proxy.ts` checks every layer against a running server. Its "Agent tokens and security layering" block checks:
- minting rules
- forged Provenance, Device and agent-token writes (alone and inside a transaction)
- tampered, unknown, expired and revoked tokens
- a token in the query string
- an unknown acting-as account
- oversize and malformed bodies
- each scope allowed and refused, including a transaction with one out-of-scope entry
- the Provenance shape and auth method

`scripts/test-workflows.ts` (a standalone suite against any Stoke base URL) checks every transition of the FHIR workflow, going back, roles, agent tokens in and out of scope, the import credential and its refusals, concurrent transitions, direct state edits, workflow changes with mappings, and the edge cases of forms (docs/workflows.md).

Its "Images (Binary)" block checks each accepted type, SVG and type/bytes mismatches, oversize bodies, missing account and out-of-scope tokens, PUT, PATCH, transactions, conditional create, the serving headers, undo delete, the sweeper (including an image referenced between the scan and the delete) and the per-account rate limit. Unit tests cover the per-address and site-wide upload limits (`src/binary/server.test.ts`), the sweeper's re-check against a stand-in server, including a failed re-check (`src/binary/sweep.test.ts`), and the live router's bodies under the shared budget (`src/live/server/route-budget.test.ts`).
