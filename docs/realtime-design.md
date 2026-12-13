# Next round: live events, subscriptions, presence, co-editing (and a path to wiki pages)

Status: decided Dec 2026: build phases A–D this round; co-editing of wiki pages built (stream E4, section 5 "As built"). Decisions: **stored Subscriptions everywhere** (browser tabs too); **Markdown source editor** (CodeMirror-style with live preview, also for the future wiki); first co-editing target was the shared Connectathon form pages; **changed Dec 11: those pages become wiki pages (Composition), and co-editing targets wiki pages first** (section 6 is pulled forward). Builds on `docs/live-events-design.md` (presence decisions) and `docs/security-model.md`.

## Principles

1. **FHIR resources are the record. Events carry the motion between saves.** Nothing ephemeral is written to HAPI.
2. **Durable drafts only where FHIR already models drafts:**
   - QuestionnaireResponse `in-progress`
   - Composition `preliminary`
   - an explicit draft resource for wiki pages
3. **Every byte in or out goes through the proxy's security layer.** The identity layer is open and pluggable; everything below it is real (principal, token scope, write rules, Provenance).
4. **A standards face for everything external:**
   - topic-based Subscriptions for change events
   - FHIR messaging (`$process-message`) for client-originated events
   - JSON Patch / FHIRPath Patch for field edits
5. **One mechanism per concern, shared by every kind** (issues, forms, Connectathon pages, future wiki pages), driven by the kind registry.

## 1. The event bus (inside the proxy)

- **In-process publish/subscribe.** There is one app server, so no broker is needed; the design keeps a seam for Redis or Postgres NOTIFY later.
- **Event sources:**
  - **Committed writes.** Emitted after each successful proxy transaction: type, id, new version, space, principal, auth method, via-agent, and the fields changed when known.
  - **Backstop reader.** A single server-side poll of `Provenance?recorded=gt…` and `_history?_since` catches writes that bypassed the proxy (admin scripts), so streams are complete.
  - **Client messages.** Presence and co-editing updates arrive through `$process-message`.
  - **Computed events.** For example "track readiness changed" or "FMM 2 verdict changed": recomputed when their inputs change, and emitted only on a real change.
- **Every event gets a monotonically increasing number per stream.** A bounded **replay buffer** (e.g. last 10 minutes, or N events per topic/subject) serves `Last-Event-ID` resume and `$events` catch-up. If a resume falls outside the buffer, the client gets a `gap` event and does a full refetch.

## 2. Subscriptions (topic-based, R4 backport)

- **Topics** are published as conformance resources by `scripts/conformance.ts`. In R4 the backport represents topics with cross-version Basic resources; verify the IG's exact shape when building. Topics:

| Topic | Trigger | Filters (`canFilterBy`) |
|---|---|---|
| `site-activity` | any committed write | kind |
| `space-activity` | writes in a space | space, kind |
| `object-activity` | writes to one resource and its comments/responses | focus |
| `issue-changed` | Task create/update/delete | space, type, assignee, status |
| `comment-posted` | Communication create | focus, space, mentioned |
| `form-response-submitted` | QR completed/amended | form, space |
| `form-request-completed` | fill-form Task → Done | owner, space |
| `decision-decided` | decision Task → Done | space |
| `connectathon-result-recorded` | result QR created | track |
| `readiness-changed` | computed | event, track |
| `presence` | client message | subject, space |
| `doc-update` | client message (co-editing) | doc |

- **Two kinds of subscribers:**
  - **Durable Subscriptions**, for agents and servers. A `Subscription` stored in HAPI, created through the proxy:
    - The owner is the principal. A token's scope limits which topics and filters it may subscribe to, and there's a per-principal cap.
    - Channels: `rest-hook` (the proxy POSTs notification Bundles to an HTTPS endpoint, with retries) or our custom `sse` channel.
    - `$status` and `$events` are supported.
  - **Browser tabs also use Subscriptions** (decided; since the Dec 2026 load tests they are held in the proxy's memory, not stored in HAPI, see "As built (load)" below).
    - Each tab creates a `Subscription` through the proxy, with channel `sse`, its topics and filters, and a short `end` (about 15 minutes from now). The proxy renews `end` while the tab's stream is connected; the tab deletes the Subscription when it leaves.
    - A sweeper deletes ended or long-disconnected Subscriptions.
    - Visitors without an account may create them too: owned by "anonymous", capped per IP, and limited to read-visible topics.
    - Uniform and inspectable: `GET /fhir/Subscription?status=active` shows who is listening to what.
- **The SSE channel:**
  - `GET /fhir/$stream?topic=…&filter=…`, or `?subscription=<id>,<id>` for durable ones.
  - Auth via the `Authorization` header (browsers read it with `fetch()`). For `EventSource`, a short-lived single-use binding token is obtained like `$get-ws-binding-token`.
  - Frames are named events:
    - `fhir-notification`: an R4-backport notification Bundle (SubscriptionStatus as Parameters) with id-only content by default
    - `presence`: a message Bundle
    - `doc-update`: a message Bundle
    - `heartbeat`
    - `gap`
- **Clients** refetch what they show (skipping their own writes), with a polling fallback when the stream is down.

### As built (stream E1)

- **Topics in R4.** The backport IG 1.1.0 (published) leaves SubscriptionTopic out of scope for R4. Its 1.2.0-ballot build adds an optional form, followed here: a `Basic` with `code` = `http://hl7.org/fhir/fhir-types|SubscriptionTopic` and the R5 elements as cross-version extensions (example `Basic/r4-encounter-complete`; url, version, name, title, date, description and the status modifierExtension use `http://hl7.org/fhir/5.0/StructureDefinition/extension-SubscriptionTopic.*`, while resourceTrigger, canFilterBy and notificationShape use `.../4.3/...`). `scripts/conformance.ts` stores them as `Basic/topic-<code>`; the canonical `…/fhir/SubscriptionTopic/<code>` is answered by the proxy.
- **HAPI's validator** accepts these Subscriptions only with the backport profile and at least one filter of the form `Type?name=value`, and wants a `channel.endpoint` for rest-hook. So every stored filter carries a resource type (`Task?space=SIG`), an unfiltered Subscription stores `name=*`, and sse Subscriptions use `channel.type` rest-hook + `backport-channel-type` sse (the IG's custom-channel pattern) with the `$stream` URL as endpoint.
- **Event numbers** are server-wide and only go up, also across restarts (time-based). They are not consecutive per Subscription, so a lost range is always announced with `gap` rather than inferred from a hole. A Last-Event-ID from before a restart always gets `gap`.
- **Dropped topics:** readiness-changed and connectathon-result-recorded went with the simplified Connectathon pages (readiness checks, results and FMM 2 were removed). The computed-event hook (`live.computed.register`) stays for the next computed value.
- **Code:** `src/live/topics.ts` (topics, filters, matching), `src/live/notification.ts`, `src/live/server/*` (bus, facts, subscriptions, stream, backstop, computed), `src/live/client.ts` (the browser).

### As built (load): tab Subscriptions in memory

- **Why:** every tab open, navigation and close was a Subscription POST, PUT or DELETE in HAPI (plus a renewal PUT every few minutes and the sweeper's deletes), and the backstop's `_history` poll then read them all back. A Connectathon day with 150 open tabs made Subscription writes the largest share of HAPI writes.
- **What:** an `sse` Subscription made without an agent token (a browser tab, signed in or anonymous) is held in the proxy's memory only. It has the same shape, id, version, rules (owner, caps, scope, `end` limits) and endpoints: `POST Subscription` returns it, `GET Subscription/<id>` and `_history` read it, `PUT` and `DELETE` change it, `$status`, `$events`, `$binding-token` and `$stream` work as before. Searches (`GET Subscription?…`) return HAPI's stored ones plus the in-memory ones that match `_id` and `status`; with any other search parameter only stored ones are searched.
- **Abandoned tabs.** The browser adds the `browser-tab` coding from Stoke's `CodeSystem/subscription-lifecycle` to `Subscription.meta.tag`. If a tab disappears before attaching a stream or after disconnecting its last stream, the proxy holds the subscription for 90 seconds to allow reconnection. A successful update or fresh binding token restarts that window. The next sweep (once a minute) or subscription creation removes idle entries before applying quotas. Explicit SSE clients that omit this tag keep their usual lifetime. Agent and rest-hook subscriptions never use this idle cleanup.
- **Durable ones stay in HAPI:** every rest-hook Subscription, and every Subscription made with an agent token (sse too), because agents expect them to survive a restart and to be found later. A tab's Subscription changed to rest-hook moves into HAPI under the same id.
- **Restarts:** in-memory Subscriptions are gone; a tab's stream reconnects, gets 404 for them, makes new ones and resumes with `Last-Event-ID` (or `gap`). Tab Subscriptions that older versions stored in HAPI are deleted from it at startup.
- **Cost:** about 2 kB of memory per Subscription (three or four per tab).

## 3. Presence (decided, see `docs/live-events-design.md`)

- FHIR message Bundle (`MessageHeader` + `Parameters` payload), sent to `POST /fhir/$process-message`, stamped with the true principal, fanned out, never stored.
- Replay buffer for late joiners. Visible to anyone viewing; broadcast by anyone with an account or token.
- `section` says which part is being edited (cursors and selections travel as co-editing awareness, section 5).
- **As built (stream E3):** see `docs/live-events-design.md`, "As built". The wiki editor sends presence `editing` with section `page`; cursors are not presence (E4 dropped the reserved `cursor` parameter).

## 4. Writes: field-level, conflict-light

- **Structured fields save immediately, one field at a time.** Status, assignee, priority, labels, links, sprint, due date, single-answer form items.
- **PATCH through the proxy:**
  - Accept **JSON Patch** (with `test` preconditions) and **FHIRPath Patch** (addressed by expression).
  - The proxy reads the current version, applies the patch to compute the result, runs the write rules on the **result**, then forwards with `If-Match` on the version it checked, retrying on a race.
  - HAPI's failed `test` (HTTP 400, HAPI-1272) is mapped to **409 with the field named**.
- **App edits become field intents:**
  - set-like operations (add or remove a label or link) never conflict
  - single-value fields carry a `test` of the value the user saw
- **History gains:** per-field "blame" (last editor from Provenance), a field-level diff between any two versions, "restore this version" (a new version), and "changed since you last looked".

## 5. Co-editing

- **The unit is a "doc": one long-text field of one resource.**
  - Doc id = resource reference + path, e.g. `Task/sig-23#description`, `QuestionnaireResponse/x#item[linkId=4.2]`, and later `Composition/p#section[id=intro]`.
  - The kind registry declares which fields are docs.
- **A CRDT per doc** (Yjs-style):
  - Updates travel as `doc-update` messages (`$process-message` in, the stream out), tagged with the **base version** they started from.
  - Only principals who may write the resource can send updates; the proxy enforces this with the normal rules and token scopes.
  - Cursors and selections ride on presence.
  - The CRDT state itself is never stored: each session seeds from the saved text, and later joiners get saved text + buffered updates since that base.
- **Checkpoints write the record:**
  - **Issue descriptions:** coalesced autosave (on pause, at most one version per ~60 s, and when the last editor leaves). The Provenance on that version lists every contributor in the session, including agents.
  - **Wiki pages** (including Connectathon track and event pages, since Dec 11):
    - The draft is the page's shared draft Composition (`<page id>-draft`), autosaved (src/wiki/draft.ts).
    - **Publish** (`POST Composition/<id>/$publish`) makes a copy of it the page's next version; the draft stays, and its earlier versions are expunged once the publish is answered (the publish's Provenance has already named everyone who wrote the draft since the last publish). Readers see published versions; editors see "Unpublished changes" when the draft differs.
- **External writes during a session** (an agent's PATCH, an API client):
  - The session receives the change event.
  - The text is merged 3-way into the live doc (base → external).
  - Other fields are refreshed.
  - The next checkpoint uses the new base.
- **Crash safety:** a last-leave checkpoint, a local copy in each browser (IndexedDB) offered back on return, and durable drafts for forms. At worst, a few seconds of typing are lost if everyone leaves at once and the server restarts.
- **Editor (decided):** a Markdown source editor (CodeMirror-style) with live preview, bound to the CRDT, storing Markdown. The future wiki uses the same editor.

### As built (stream E4: wiki pages)

- **The doc:** one per page draft, id `Composition/<page id>-draft`: the whole page as one Markdown text (Yjs `Y.Text "markdown"`) and its title (`Y.Map "meta"`, key `title`). CodeMirror 6 is bound with y-codemirror.next (remote cursors and selections, always labelled with the person's name; undo undoes only your own typing). Code: `src/wiki/coedit.ts` (browser session), `src/wiki/merge.ts` (3-way merge, leader, checkpoint timing; tested in `merge.test.ts`), `src/live/doc.ts` (message shape), `src/live/server/docs.ts` (proxy).
- **Messages** (`POST /fhir/$process-message`, MessageHeader.eventCoding from `CodeSystem/doc`): `join`, `update`, `awareness`, `checkpoint`. Payload Parameters: `doc`, `session` (the tab), `lineage` (which CRDT history the copy belongs to), `base` (the saved version as a versioned reference: `Composition/<id>-draft/_history/<n>`, or the page's when there is no draft), `update` (base64 Yjs update; for `awareness` a y-protocols awareness update), `state` (join: the sender's state vector), `hash` (checkpoint: hash of the saved title and text). The proxy stamps `who` / `via` and fans out on topic `doc-update` (attrs `doc`; SSE `event: doc-update`). Each tab adds a fourth Subscription (doc-update, filter `doc=`).
- **Seeding and joining:** a copy is seeded from the saved draft (or the published page) with a new random lineage. `join` sends the copy's whole state and state vector. No session on the server: this copy starts it (`fresh`). Same lineage (a reconnect): the server takes what the joiner has that it lacks (fanned out as an update) and answers with what the joiner lacks: plain CRDT sync. Another lineage (a new tab, or a tab from a session that ended): the joiner gets the session's state, starts over from it and merges its own unsent typing as text (3-way, base = the text it last knew the server had).
- **The server's buffer** is the session's Yjs state in memory: everything since the session was seeded, merged (a late joiner gets saved text + unsaved typing in one update). It is bounded (2 MB per doc, 300 docs), dropped when no editor has sent anything for 90 s, and dropped at once when the draft is deleted with no one in it. Deviation from the plan: it is not reset at each checkpoint, because a joiner cannot rebuild the CRDT history from saved text; instead it is merged (compacted) on every update.
- **Server restart:** clients reconnect (stream handshake → `join`); the first one back starts the session again with its whole copy (same lineage), and the others sync into it as CRDT peers. No re-seeding from text is needed, so no typing is lost and nothing is duplicated; a copy from another lineage merges as above.
- **Checkpoints:** only the leader saves: the editor with the lowest session id among those heard from in the last 12 s (each tab re-sends its awareness every 5 s, so a closed or crashed tab drops out within 12 s; an explicit leave hands over at once). The leader saves after 1.5 s without a change, at least every 10 s while typing goes on, never within 5 s of the page's last save (anyone's; a saved checkpoint message counts), only when the text differs from what is saved (cursor and awareness traffic never saves), and at once when it leaves (a keepalive PUT on pagehide) or publishes. Typing is sent at most every 100 ms per editor and cursor moves at most every 250 ms. The PUT carries If-Match on the base and `X-Stoke-Doc-Lineage`; the proxy stamps the lineage on the draft (extension `co-edit-lineage`, removed from any write without the header). Success is announced with a `checkpoint` message, so everyone knows what is saved ("Saved" vs "Saving…") and the server answers joiners with the current base.
- **Outside changes:** change events for the draft wake the leader, which reads it: a version carrying this session's lineage is adopted as the base; anything else (an agent's PATCH or PUT, a discard) is merged 3-way (base → theirs) into the live doc as one transaction and its version becomes the base (announced with `checkpoint`). A 409 on save does the same, then saves again.
- **Publish is a snapshot (Confluence-style).** The publisher's tab saves, then `$publish` of that draft version (409 → merge, retry). `$publish` writes the page's next version as a copy of the draft and leaves the draft alone: it stays the session's document, so nobody leaves edit mode, nothing is re-seeded or merged, and the other editors see nothing but the status line ("Published · 3 editing" while the text equals the published page, then "Saving…"/"Saved" once typing resumes; every editor follows the page's change events for that). Readers and new viewers load the published version; people with edit rights see "Unpublished changes · Open the editor" when the draft differs from it.
- **Contributors:** everyone who sent updates to the doc is added to the draft's `author[]` at each save and named as an author in that save's Provenance. A publish credits the publisher plus every author in the draft's Provenance since the page's previous version (agents included); the proxy's in-memory co-editor list starts over at each publish.
- **Crash safety:** unsaved text is kept in localStorage per editor and draft (`stoke.unsaved.<editor>.<doc>`, with its base text). An editor can review a three-way merge when their local changes differ from the saved draft, even if someone else has saved since. If the draft changes during review, the editor must refresh the comparison before applying it.
- **UI:** the editor header shows the presence avatars, a status line ("Published · 3 editing", "Saved", "Saving…", "Offline — your changes are kept on this device") and one fixed note line ("Readers see the published version until someone publishes." plus "Discard unpublished changes" when there are any), so nothing above the editor moves. The draft conflict banner ("… saved the draft while you were typing · Load their version · Keep mine") and `useDraft` are gone.
- **Not yet:** issue descriptions (`Task/<id>#description`) use the same mechanism next: a doc per description, checkpoints as PATCH with a `test` of the base text; the doc-update topic already accepts such doc ids and issue-scoped tokens.

## 6. Confluence-like wiki pages (built Dec 11, stream W; co-editing is E4)

- **A page is a `Composition`:**
  - `subject` = the space Group, `title`, `author`(s), `date`, `status` (`preliminary` | `final` | `amended`).
  - `section[]` = headings with section text. FHIR narrative is XHTML; the Markdown source goes in an extension so editing round-trips.
  - The page tree is an extension `parent-page` → Composition, plus an `order`.
  - Version history is the Composition's `_history`.
- **Draft and publish:**
  - Readers see the published page.
  - The **shared draft is a separate `preliminary` Composition** carrying a `draft-of` link to the page. Co-editing happens on the draft (section-level docs, section presence).
  - **Publish** copies the draft into the page as a new version, with Provenance listing who wrote since the last publish; the draft stays the shared working copy. This matches Confluence's model (shared draft, publish = version).
- **Wiki features that reuse this round's mechanisms:**
  - section-anchored and text-range comments (Communication + an anchor extension)
  - `[[Page]]` and `SIA-3` links (both directions via `link-target`)
  - live embeds: a query's issue list, a form, a Connectathon dashboard
  - templates (a page from a template Composition)
  - full-text search (`_text` / custom SearchParameters)
  - restore a version; diff two versions by section
- **Attachments, later:** `DocumentReference` + `Binary`, same proxy rules.
- **Built (stream W, Dec 11):**
  - Model and Markdown ↔ sections: `src/wiki/model.ts`. The editor edits the whole page as one Markdown text (CodeMirror 6, live preview). Text before the first `##` is the summary section (code `summary`); each `## Heading` is a section, coded by its heading text (Links, Description, Roles, Scenarios, Key dates, Details / Track details / Event details; case-insensitive); under Roles and Scenarios each `### Name` is a sub-section (code `role` / `scenario`, title = the name). Elsewhere `###` is plain Markdown in the section. Headings inside code fences are text. `<!-- … -->` are hints: kept in the source, never rendered.
  - Page tree: `parent-page` + `page-order`. Templates are pages of type `wiki-template` in a space; "New page" copies one (`from-template` = Composition/<id>/_history/<n> as a uri). Home pages (category `home`) are the Connectathon event and track landing pages.
  - Draft and publish: one module, `src/wiki/draft.ts` (getDraft, saveDraft with If-Match, publishDraft, discardDraft, useDraft); the proxy's `$publish` writes the page from the draft, with a Provenance naming the publisher and every contributor (E4: the draft is kept, and contributors are counted since the last publish). Drafts are separate Compositions at a fixed id, so co-editing (E4) can work on the draft (PATCH works on it) without touching the published page.
- **The kind registry gains `page`.** Comments, history, links, the FHIR view and agent pivots then work for pages unchanged.
- **Built (Dec 2026): page building blocks** (docs/page-blocks.md): live lists (any list kind, the query language, `show` columns, sort, CSV, one tab Subscription), page properties (any page; a template may declare types), `![[Page#Section]]` and `[[Page]]` resolved by id, GitHub alerts, the outline, mentions to the Inbox, and action items (checklist lines naming a person, derived `action-item` extensions; ticking edits the line, `$tick` from the reader view). Co-editing: nothing is written into the shared Yjs doc by the proxy except through ordinary draft writes (`$tick` and `$rename` update the draft as an outside change, merged 3-way by the leader); derived extensions live on the stored Compositions only, never in the text.

## 7. Security additions

- **`$process-message`:**
  - The principal must be able to read the subject (presence) or write it (doc updates).
  - Token scopes apply, as do size and rate limits.
  - Forged `who` is impossible, because the proxy stamps it.
- **Durable Subscriptions:**
  - Owned by their principal; filters limited by token scope.
  - rest-hook endpoints must be HTTPS. A verification handshake happens on create, and failing endpoints are suspended.
- **Streams** are read-only and follow read visibility (open today). Session streams cap topics and filters per connection.
- **PATCH:** the write rules always evaluate the computed result. Conditional or bulk PATCH is refused.
- **All new rules get `test-proxy.ts` checks.** The independent adversarial audit covers this round too.

## 8. Phases

| Phase | Delivers | Visible result |
|---|---|---|
| A | event bus, session SSE streams (ping + refetch), backstop reader, PATCH path and field intents | instant updates everywhere; conflicts only on the same field |
| B | topics, durable Subscriptions (rest-hook + SSE), `$status`/`$events`, llms.txt + agent prompts that subscribe | agents get notified ("tell me when a response arrives") |
| C | presence (messages, replay buffer, avatars per page and section, advisory editing) | see who's here, and who's editing what |
| D | co-editing: shared form pages (draft QR + Publish), then issue descriptions (coalesced checkpoints) | Connectathon leads write a report-out together |
| E (future) | wiki pages on Composition with draft-of, page tree, embeds, anchored comments | Confluence-like pages per space |

Testing:
- Multi-context Playwright: two or three browsers editing the same page, a stream reconnect after a server restart, and an agent PATCH arriving mid-session.
- Proxy tests for every rule.
- Event-number resume tests.
