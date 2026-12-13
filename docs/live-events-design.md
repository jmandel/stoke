# Presence design history

See [workspace architecture](workspace-architecture.md#how-clients-stay-current) for the current protocol and recovery behavior. This document preserves the original presence design and implementation notes.

## Change events (explored, not decided)

- **Source:** the proxy publishes an event after every successful write. It already knows what changed, who did it, whether it was "via agent", and the new version. One server-side reader of Provenance / `_history?_since` backstops writes that bypass the proxy (admin scripts).
- **Standards face:** topic-based Subscriptions (R4 backport IG), with topics for site, space, object and domain (form response submitted, decision decided, result recorded, track readiness changed). Subscriptions are stored in HAPI and matched by the proxy.
- **Channel:** a custom SSE channel. Each frame carries a standard notification Bundle; heartbeats use `heartbeatPeriod`. `Last-Event-ID` maps to event numbers, with `$events` to catch up.
- **Multiplexing:** one stream per tab or agent carries several Subscriptions, plus named non-FHIR event types (`event: presence`).
- **Auth:** browsers read the stream with `fetch()` and an Authorization header. If `EventSource` is used, a short-lived single-use binding token goes in the URL, as FHIR's websocket channel does.
- **Clients:** ping + refetch, skipping their own writes; polling remains the fallback.

## Presence (decided)

- **Events only:**
  - Presence never changes server state and is never written to HAPI.
  - FHIR resources are only the envelope.
  - No REST query is needed. If one is ever added, it is virtual: assembled from the live events and clearly not stored.
- **Envelope:** a FHIR message `Bundle` (`type = message`).
  - `MessageHeader.eventCoding` comes from a presence CodeSystem: `presence.viewing`, `presence.editing`, `presence.idle`, `presence.left`.
  - `source` is the client or agent instance, plus a timestamp.
  - `focus` points at the payload.
  - Payload resources use `urn:uuid` fullUrls, so they exist only in the message.
- **Payload:** a `Parameters` resource with:
  - `who`: a Practitioner reference, and for agents also the agent Device id and label
  - `subject`: what is being viewed or edited
  - `session`: a random id per tab or agent instance
  - `state` and `ttl`
  - optional `section`, e.g. a form item or "description"
- **Client → server:** `POST /fhir/$process-message`.
  - The proxy resolves the principal with the normal identity layer (picked account, GitHub, or a token whose scope covers the subject).
  - It stamps the true `who`, so presence cannot be forged.
  - It fans the message out and never forwards it to HAPI.
  - Anyone with an account or token may broadcast.
- **Server → clients:** `event: presence` on the multiplexed stream, sent to subscribers whose space or object filter matches the subject. Heartbeats repeat the message. Receivers expire entries after `ttl`; "left" is sent when possible.
- **Late joiners:** the proxy keeps an in-memory **replay buffer** of each subject's latest unexpired presence messages and replays it when a stream connects. This is transport memory, not FHIR state, and it is lost on restart without harm.
- **Visibility:** anyone viewing can see presence, the same as reads. Agents appear "via agent".
- **Editing awareness:** advisory events ("Demo User is editing the description") and a warning before saving over someone's in-progress edit. If-Match still blocks stale saves. Richer shared editing: see below (open).

### As built (stream E3)

- **Code:** `src/live/presence.ts` (message shape, shared), `src/live/server/presence.ts` (checks, stamping, limits, replay buffer), `src/live/presenceClient.ts` (the browser), `src/views/kit/Presence.tsx` (avatars, editing marker). `$process-message` is answered inside `live.route` (src/live/server/index.ts), so server.ts is unchanged.
- **Message:** `MessageHeader.eventCoding` = `CodeSystem/presence` (`viewing | editing | idle | left`); the payload `Parameters` has `who` (Practitioner, stamped), `via` (the agent token's Device, stamped), `subject`, `space` (stamped from the subject), `session`, `state`, `ttl` (5–300 s, default 60), optional `section`. Unknown parameters are refused. The proxy also stamps `MessageHeader.sender` and `Bundle.timestamp`, and answers with a response message (`response.code ok`) carrying the stamped payload.
- **Subjects:** Task, Group, Questionnaire, QuestionnaireResponse, Composition, Basic; the subject must exist. Its space comes from the same facts as change events (a Composition's `subject` Group counts).
- **Replay buffer:** per subject, the latest message per (who, session); `left` removes it, entries expire `ttl` after arrival. Replayed when a stream attaches and when a presence Subscription's filters change (PUT), as `event: presence` frames without `id:` and with `replay: true`; the replayed `ttl` is what remains. Live presence messages are not in the Last-Event-ID buffer (`replay: false`): a reconnect gets the presence replay instead.
- **Browser:** each tab adds a third Subscription (topic presence, filter `space=<the space shown>`, or `subject=` when there is no space) and filters by subject locally. Pages call `useHere(subject, space)` (space pages at level 0, objects at level 1, so an issue opened over the board wins); editors call `useEditing(subject, section, open)`. The tab sends on change (coalesced over 60 ms), every 20 s (ttl 60), `idle` while hidden, `left` for the old subject on navigation and on pagehide (keepalive). Nothing is sent without an account or while live updates are paused. A person's own other tabs are not shown; their agents are.
- **UI:** up to four avatars and "+N" next to the agent menu in object headers (issue, form, response) and in space headers (board, backlog, list, reports, overview, track and event pages); idle faces are faded, editing faces have a blue ring; the tooltip lists "Name: viewing / editing the description / away", agents as "Owner via agent (label)". The issue description shows "Demo User is editing" beside its heading, and Save asks once ("… is also editing the description. Save anyway?"). Changing a saved form response (amend or continue, `/forms/<id>/fill?response=…`) sends `editing` with the focused question's linkId as section, and shows others editing it above the form.
