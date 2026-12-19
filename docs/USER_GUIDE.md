# Stoke User Guide

**Welcome to Stoke** — a unified workspace for the HL7 community that brings together Working Group Meetings, conference calls, Spaces & collaborative wiki pages, specification trackers, ballots, forms, and the HL7 community directory in one fast, FHIR R4-backed web app.

Whether you are attending your first HL7 Working Group Meeting (WGM), triaging FHIR specification feedback, or chairing a busy Work Group, this guide walks you through everyday tasks step by step.

---

## Contents

- [Quick-Start: Stoke in 60 Seconds](#quick-start-stoke-in-60-seconds)
- [1. Navigating HL7 Working Group Meetings & Building *My Agenda*](#1-navigating-hl7-working-group-meetings--building-my-agenda)
- [2. Tracking Weekly Conference Calls & Subscribing to `.ics` Feeds](#2-tracking-weekly-conference-calls--subscribing-to-ics-feeds)
- [3. Spaces & Real-Time Collaborative Wiki Editing](#3-spaces--real-time-collaborative-wiki-editing)
- [4. Filing, Searching & Voting on Issues (Tracker & Ballot Workflows)](#4-filing-searching--voting-on-issues-tracker--ballot-workflows)
- [5. Finding People & Affiliations (`/people`)](#5-finding-people--affiliations-people)
- [6. Working Group Chair Playbook](#6-working-group-chair-playbook)
- [7. Connecting AI Assistants & Scripts with Personal Agent Tokens](#7-connecting-ai-assistants--scripts-with-personal-agent-tokens)
- [8. Quick Reference & Tips](#8-quick-reference--tips)

---

## Quick-Start: Stoke in 60 Seconds

### What Stoke Unifies

Instead of bouncing across five separate HL7 tools, Stoke connects them into one linked workspace:

| Classic HL7 Tool | Where It Lives in Stoke | What Gets Better |
| --- | --- | --- |
| **Whova / WGM App** | **Meetings** (`/meetings`) | Quarter-grouped WGM schedules, instant **My agenda** filtering, overlap alerts, slide decks, and `.ics` export |
| **HL7 Conference Call Center** | **Conference Calls** (`/calendar`) | Local time zone display, Work Group & series filters, personal **My calendar**, and live `.ics` subscriptions |
| **HL7 Confluence Wiki** | **Spaces** (`/spaces`, `/s/:key`) | Real-time multiplayer Markdown co-editing, hotel-Wi-Fi offline recovery, `[[Wikilinks]]`, and embedded live issue tables |
| **HL7 Jira & Ballot Desktop** | **Issues** (`/issues`, `/t/:key`) & **Ballots** (`/ballots`) | Split-pane triage, instant filter pills + query mode, live updates, bulk revision snapshots, and guided HL7 workflows |
| **Member & Co-Chair Rosters** | **Community** (`/community` / `/people`) | One searchable directory linking people, organizations, leadership terms, wiki pages, and meeting talks |

![Stoke Home workspace showing My work, recent issues, recently published pages, pinned spaces, and trackers](./guide-shots/01-home-or-spaces.png)

### Top Navigation at a Glance

| Control | Route | What It Opens |
| --- | --- | --- |
| **Spaces ▾** | `/spaces` | Quick-switch dialog to jump to any Work Group space (and star favorites to pin them on Home) |
| **Home** | `/` | Your personal hub: *Pick up where you left off*, **Issues** (*Recent activity*, *Assigned to me*, *Reported by me*), *Recently published*, *Drafts*, *Pinned spaces*, *Saved searches*, and *Trackers* |
| **Issues** | `/issues` | Full issue navigator and tracker workbench (`FHIR`, `CDA`, `UP`, `HTA`, `PSS`, `FMG`, `BALLOT`, `BALDEF`) |
| **Conference Calls** | `/calendar` | Weekly HL7 conference call schedule, **My calendar**, and iCal subscription links |
| **Meetings** | `/meetings` | HL7 WGMs, Connectathons, and DevDays schedules, slides, videos, and **My agenda** |
| **Ballots** | `/ballots` | Ballot signup, feedback lookup, and voting workflows |
| **Community** | `/community` or `/people` | Unified directory of HL7 people, organizations, memberships, and leadership |
| **Forms** | `/forms` | Structured pages, form templates, and response collections |
| **Inbox** | `/inbox` | **My work** (assigned issues, followed issues, and open action items from published pages), **Requests**, and **Mentions** |
| **Analytics** | `/analytics` | Interactive HL7 and FHIR issue/activity dashboards |
| **Search Stoke** | `/find` (`Ctrl+K` / `⌘K`) | Global search across pages, issues, spaces, and people |
| **+ Create** | Shortcut `C` | Quick-create an **Issue**, **Page**, **Meeting minutes**, **Form template**, or **Form collection** |
| **Terminal icon** | `/agents` | Manage personal **Agent access** tokens and read `/llms.txt` |
| **Help icon (`?`)** | `/guide` (or `/help`) | Open this illustrated **Stoke User Guide** |
| **Choose account** / Avatar | Account menu | Switch demo persona, sign in with GitHub, open **My profile**, toggle **Dark / Light appearance**, or view **Keyboard shortcuts** |

### Trying Stoke Live vs. Signing In

You can explore the live public preview at **`https://stoke.exe.xyz`** (which redirects to **`https://stoke.fhir.me`**):

- **Public Simulation & Demo Personas:** On the public preview, click **Choose account** in the top-right corner to open **Choose a demo account**. Pick **Demo User** to try everyday community workflows, **Demo Super Admin** to explore space management and FHIR/CDA triage, or search for any participant name to see Stoke from their perspective.
  > **Note:** On the public preview, edits are public, data may be reset periodically, and nothing counts as an official HL7 action. Never paste private meeting links, passcodes, or confidential details into a shared demo instance.
- **GitHub Sign-In (OAuth-enabled deployments):** On deployments configured with GitHub OAuth, click **Choose account → Sign in with GitHub** to authenticate with your own identity. Your session stays tied to your account until you choose **Sign out** from the account menu.

---

## 1. Navigating HL7 Working Group Meetings & Building *My Agenda*

Open **Meetings** (`/meetings`) to browse HL7 Working Group Meetings, Connectathons, and DevDays. A banner at the top highlights the **Happening now**, **Up next**, or **Most recent** event; below it, filter the archive by **All**, **WGM**, **Connectathon**, or **DevDays**, or search by city, year, or title.

![Live WGM Meeting schedule showing day tabs, My agenda toggle, track and room filters, WGM quarter headings, and planned sessions](./guide-shots/02-meetings-agenda.png)

### Inside a Meeting

Every meeting page (`/meetings/:eventId`, such as `/meetings/septw_202609`) organizes everything into focused tabs:

- **Agenda:** The full day-by-day schedule grouped by time slot and WGM quarter (`Q1`–`Q4`), with a **Now** / **Next** live strip automatically appearing while a meeting is underway.
- **People:** Speakers and (when available) attendees, with links straight to their Stoke profiles.
- **Slides & Videos:** Downloadable slide decks, handouts, and session recordings in one place.
- **Venue** (or **Rooms** for virtual meetings): Room directory and venue details.
- **Discussion** & **Photos:** Community discussion posts and event photos (shown when the meeting includes them).
- **About this meeting:** Expand the disclosure under the meeting dates for overview prose, **Exhibitors & sponsors**, and related wiki pages.

### Building *My Agenda* (Laptop or Phone)

1. **Pick a day** from the day strip across the top (`Sat 19`, `Sun 20`, `Mon 21`, …, or **All N days**). Times automatically show in the meeting's time zone—with a friendly reminder if your device is in a different zone (for example, `times in EDT (you're on CDT)`).
2. **Filter the noise** using:
   - **Search titles, speakers, rooms…** for instant keyword filtering
   - **Tracks** to pick one or more Work Groups or Connectathon tracks
   - **All rooms** to see everything happening in one room
   - **Meals & breaks** checkbox to show or hide breakfast, registration, and break rows
3. **Add sessions to your plan:** Click **`+`** beside any session row (it turns into a blue **`✓`**). On an individual session page, click **Add to my agenda**—or simply press **`a`** on your keyboard.
4. **Flip between everything and your plan:** Use the **All** ⇄ **My agenda** toggle in the agenda bar. Stoke keeps your active day, filters, and scroll position in place so you never lose your spot.
5. **Spot double-bookings early:** If two planned sessions overlap in time, Stoke marks them inline with **Overlaps \<session title\>**.
6. **Export to your phone or calendar app:** Click **Export my agenda (.ics)** to download a multi-event calendar file of every session you picked, or click **Add to calendar (.ics)** on any individual session page.

> **Tip — Works with or without an account:** If you have not signed in, **My agenda** saves immediately in your browser's local storage. When you are signed in (or using a demo account), your picks sync to your Stoke account across devices.

### Opening a Session Page

Click any session title to view everything for that quarter in one clean reading column:

- **Organizer updates:** Any room changes or schedule notices affecting that session appear at the top (and as inline megaphone badges on the Agenda list).
- **Slides & recordings:** Direct links to PDF slide decks, handouts, and recordings.
- **Speakers:** Linked names jump directly to each speaker's Stoke profile and affiliations.
- **Join online:** Virtual room links, Meeting ID, and a one-click **Copy passcode** button.
- **Polls, Questions & Discussion:** Session polls and Q&A threads.
- **More from \<Track\> at this meeting:** Jump straight to the Work Group's other quarters without losing track context.

### On-Site WGM Phone Usability

Stoke Meetings is designed for hallway navigation on your phone—day tabs stay reachable at the top, session pick targets (`+` / `✓`) are thumb-sized on the right edge, and room names sit right alongside every session.

<p align="center">
  <img src="./guide-shots/07-meetings-mobile.png" alt="Mobile view of Stoke WGM Agenda showing day tabs, My agenda toggle, filters, and thumb-friendly session checkmarks" width="360">
</p>

---

## 2. Tracking Weekly Conference Calls & Subscribing to `.ics` Feeds

Open **Conference Calls** (`/calendar`) to view every HL7 Work Group call—or open a single Work Group's schedule directly at `/s/<SPACE_KEY>/calendar` (for example, `/s/FHIRI/calendar`).

![Conference Calls schedule showing All calls and My calendar tabs, Agenda/Week/Month switcher, filters, and upcoming HL7 Work Group calls](./guide-shots/03-calendar-calls.png)

### Finding the Calls You Care About

- **Switch layouts:** Toggle **Agenda**, **Week**, or **Month** in the toolbar. Jump dates with **Today** (key `T`), **Previous** (`←`), **Next** (`→`), or click the date range to open the date picker.
- **Local time + Eastern reference:** Every schedule displays in your browser's local time zone. Click any call to open **Call details**, which also prints the authoritative US Eastern start time.
- **Filter by Work Group or series:** Use **Search calls** for keywords, or click **Filters** to select multiple **Groups**, narrow to specific **Series**, or check **Hide cancelled calls**. URLs preserve your filters and date range so you can share a filtered view with colleagues.

### Building *My Calendar* in Stoke

Click any call to open **Call details** (you will need to choose an account or sign in first):

- Under **My calendar in Stoke**, check any combination of:
  - **This date** (follow a single occurrence—it follows the call even if rescheduled)
  - **Every date in this series** (follow a recurring call series)
  - **All calls on the \<Group\> calendar** (follow an entire host or invited Work Group)
- On a space calendar (`/s/:key/calendar`), you can also click **Add \<SPACE\> calls to My calendar** in one click.
- Switch to the **My calendar** tab at the top of `/calendar` anytime to see only your selected calls.
- Checking a call in **My calendar** does *not* register attendance or RSVP—it is strictly your personal schedule.

### Subscribing in Google Calendar, Apple Calendar, or Outlook

1. Click **Calendar apps** at the top right of `/calendar` (or inside **Call details** to subscribe to just **This date** or the **Entire series**).
2. Choose **My calendar** (recommended—as you add or remove calls in Stoke, the same feed updates automatically) or **Current view** (to subscribe to your currently filtered Work Groups/search).
3. Optionally enter a **Feed name**, then click **Create feed link**.
4. **Copy the URL immediately** (it is shown only once for security) or click **Open calendar app** (`webcal:` link):
   - **Google Calendar (Web):** Left sidebar → *Other calendars* (`+`) → *From URL* → paste the subscription URL.
   - **Apple Calendar (macOS/iOS):** *File → New Calendar Subscription…* (or *Settings → Calendar → Accounts → Add Subscribed Calendar*) → paste the URL.
   - **Outlook:** *Add calendar → Subscribe from web* → paste the URL.
5. Need to rotate or stop a link? Reopen **Calendar apps → Manage feeds and saved views** to **Replace link**, **Revoke**, or **Delete** any saved view or feed.

> **Good to know about feeds & visibility:** Conference calls have three visibility levels—**Public**, **Group members**, and **Co-chairs**. Live iCal feeds include **public calls only** (from 90 days ago onward, including cancellations unless filtered out) and anyone who holds the feed URL can read it. Never post personal feed URLs in public chat.

---

## 3. Spaces & Real-Time Collaborative Wiki Editing

Every HL7 Work Group, Management Group, and initiative has its own **Space** (`/s/<SPACE_KEY>`). Click **Spaces ▾** in the top-left corner to open **Switch space**, type a name or key (like `FHIRI`, `CDS`, `OO`, or `BRR`), and click the star icon beside your regular spaces to pin them to **Home → Pinned spaces**. You can also browse the full **Space directory** at `/spaces`.

![FHIR Infrastructure Space showing left navigation rail, page outline tree, FHIR-I WorkGroup Home page, live Assigned issues table, and Co-Chairs aside](./guide-shots/04-wiki-editor.png)

### Navigating a Space

Each space gives you a resizable left rail (press **`[`** anytime to collapse or expand it):

- **Area tabs:** Jump seamlessly between **Pages**, **Issues**, **Calendar**, and **Forms** scoped to that space.
- **Page outline tree:** Browse nested pages, expand/collapse folders with arrow keys, type in **Find a page or label** to filter instantly, or click **`+`** to create a new child page under the current page.
- **Shortcuts:** Expand **Shortcuts** at the bottom of the rail for pinned internal and external links configured for the space.

### Real-Time Multiplayer Editing & Offline Resilience

Click **Edit** (or **Open draft** if unpublished edits are already in progress) to open the page's **Shared draft**:

- **Live co-editing:** Multiple people can edit the same draft simultaneously over WebSockets. Active viewers and co-editors appear as avatars in the top bar alongside a **`N editing`** pill.
- **Three seamless views** at the bottom bar:
  - **Write** (default visual Markdown surface with interactive tables, links, and embedded previews)
  - **Markdown** (raw source editing for power users)
  - **Preview** (exact rendered reading layout)
- **Hotel-Wi-Fi resilience:** Watch the save pill in the top bar (**Draft saved**, **Saving…**, **Offline**). If conference Wi-Fi drops mid-sentence, keep typing—Stoke caches your edits locally and automatically merges them via CRDT when you reconnect. If you close the tab while offline, Stoke displays an **Unsaved changes on this device** banner next time you open the draft so you can click **Review local changes**, inspect a redline diff, and choose **Merge into draft**, **Copy text**, or **Discard local copy**.

```mermaid
flowchart LR
  Read["Published Page"] -->|"Click Edit / Open draft"| Draft["Shared Draft (Live Co-Editing)"]
  Draft -->|"Wi-Fi drops"| Local["Local Browser Copy (Offline)"]
  Local -->|"Reconnect / Review local changes"| Draft
  Draft -->|"Click Review changes"| Review["Redline Diff + Change Summary"]
  Review -->|"Click Publish"| Read
  Review -->|"Keep editing"| Draft
  Draft -->|"Discard changes"| Read
```

### `[[Wikilinks]]`, Slash Commands & Rich Blocks

In **Write** mode, type **`/`** on an empty line—or click **+ Insert** in the toolbar—to insert HL7-native building blocks:

| Block | How It Works |
| --- | --- |
| **Page link** (`[[Page Title]]`) | Links to another page in the space by title (click any rendered link in **Write** mode to inspect or edit it) |
| **Live section** (`![[Page Title]]`) | Transcludes live content from another wiki page |
| **Live list** | Embeds a live-updating query of issues or pages (using fenced `issues` / `pages` blocks) |
| **Issue reference** | Links an issue key like `FHIR-60140`—or simply paste an issue key directly into the editor! |
| **Action item** | Inserts `- [ ] @handle Task description due YYYY-MM-DD`; published actions assigned to someone automatically appear in their **Inbox** |
| **Motion** | Structured HL7 motion block capturing the motion text, mover, seconder, tally (yes/no/abstain), outcome, and linked/withdrawn issue keys |
| **Attendance** | Structured roll-call block (populated from the space's **Members & terms** roster!) |
| **Table**, **Callout**, **Code / JSON**, **Image**, **Attachment**, **Date**, **Mention**, **Side column**, **Add a form**, **Template link** | Full rich-page toolkit; you can also paste spreadsheet tables, JSON snippets, or images straight from your clipboard |

### Publishing, Versions & Organizing Pages

- **Draft vs. Publish:** Changes in a shared draft never affect readers until someone clicks **Review changes**, inspects the redline diff, adds an optional **Change summary**, and clicks **Publish**.
- **Version history & restore:** Click **Version N** in a page's byline to open the **Versions** panel, inspect any historical version, and click **Restore as draft** to bring an older snapshot into the shared draft for review.
- **Rename:** Open the shared draft, edit the page title at the top of the canvas, and publish.
- **Move, copy, or archive:** Click the folder icon (**Move, copy or archive page**) in the page ribbon to open **Organize page**:
  - **Move branch:** Relocate a page and all its descendants to a new parent, position, or even a different space (cross-space moves show a full preview of affected pages, drafts, links, and access before committing).
  - **Copy page:** Duplicate the published text into a fresh shared draft.
  - **Archive & Restore:** Archiving removes a branch from the page tree, search, and live lists while keeping direct links and history intact. Restore anytime from the banner on the archived page or via **Archived pages** in the space's **Pages** directory.

### Structured Form Pages

Some wiki pages (such as Implementation Guide Proposals or Connectathon Track pages) are backed by a form template. When you edit a structured page, Stoke presents labeled form controls alongside rich Markdown passages—and every field still co-edits live in real time via shared CRDT state. If a page ever outgrows its template, choose **Convert to freeform** inside the editor to turn its answers into ordinary Markdown while keeping the page URL, comments, and version history.

---

## 4. Filing, Searching & Voting on Issues (Tracker & Ballot Workflows)

Open **Issues** (`/issues`) or jump directly to a specific tracker—such as **FHIR Specification Feedback** (`/t/FHIR`), **CDA** (`/t/CDA`), **UTG Proposals** (`/t/UP`), **HTA** (`/t/HTA`), **PSS** (`/t/PSS`), or **FMG** (`/t/FMG`).

![FHIR Specification Feedback workbench showing filter pills, status count tools, issue list, and an open issue in the split preview pane](./guide-shots/05-issues-tracker.png)

### Searching & Filtering Like a Pro

- **Visual Filters ⇄ Query Mode:** Use **Filters** mode to click **`+ Add filter`** and pick fields visually, or toggle **Query** mode to type structured queries directly (click **Query guide** for syntax help).
- **Tracker Queues:** Trackers like `FHIR` provide one-click tabs for **Open issues** and **No responsible group** (the incoming triage queue).
- **Instant Breakdown & Custom Views:**
  - Click **By status** to see live counts across every workflow state and jump to any status with one click.
  - Click **Columns** to choose and reorder visible table columns.
  - Click **Save view** to create a named, shareable view (pin it to **Home** via the Saved views panel or copy its permanent link).
  - Click **Export** to download CSVs of your **Selection**, **Visible page**, or **All matches** (click **Count all matches** if a large query is in preview mode).
- **Split-Pane Triage & Keyboard Navigation:** Click any row to open the full issue beside the list without losing your search. Use **`J`** / **`K`** (or arrow keys) to move rows, **`Enter`** to open, **`X`** (or `Space`) to select checkboxes, and `Shift`-click to select a range.
- **Bulk Actions:** Selecting one or more rows reveals a floating bar for **Review & edit**, **Copy snapshot** (copies a Markdown table with pinned issue revisions—ideal for pasting straight into WGM minutes!), **Export revisions**, ballot actions, and **Agent for selection**.

### Filing, Commenting & Live Updates

- **File a new issue:** Click **+ New issue** in the tracker header—or press **`C`** anywhere and choose **Issue**—to open the guided filing form.
- **Commenting & `@mentions`:** Scroll to the discussion section on any issue to post Markdown comments. Mention teammates with `@handle` so the comment shows up in their **Inbox → Mentions**. Comments update live via Server-Sent Events (SSE) when others reply, and edited comments preserve a full redline edit history.
- **Follow an issue:** Click the **eye** icon beside an issue key to follow updates in **Inbox → Issues I follow**.

### HL7 Workflow Transitions & Ballots

Every tracker follows its official HL7 state machine—click **View workflow** in the tracker or issue header to see the interactive state diagram.

```mermaid
flowchart LR
  Submitted["Submitted"] -->|"Triage"| Triaged["Triaged (optional proposed disposition)"]
  Triaged -->|"Resolve / Vote"| ResolvedChange["Resolved - change required"]
  Triaged -->|"Resolve / Answer / Acknowledge"| ResolvedNoChange["Resolved - No Change"]
  ResolvedChange -->|"Apply"| Applied["Applied"]
  Applied -->|"Publish"| Published["Published"]
```

In `FHIR` and `CDA` specification feedback, a **Proposed disposition** is not a separate Jira status—it is a candidate disposition recorded while the issue stays `Submitted`, `Triaged`, or `Waiting for Input`. Available transitions and voting rules follow the issue type (which can be reclassified on **Triage** or **Edit**):

- **Change Request:** Requires a formal vote to resolve (`Resolve: change required`, `Resolve: no change`, `Defer`), then proceeds through `Apply` and `Publish` when changes are required.
- **Technical Correction:** Vote-free path (`Auto-approve` directly from `Submitted`, or `Will fix`, `Reject fix`, `Defer fix` from `Triaged`), sharing `Apply` and `Publish`.
- **Question:** Vote-free `Answer question` → `Resolved - No Change` (`Considered - Question answered`, resolution description required); never enters `Applied` or `Published`.
- **Comment:** Vote-free `Acknowledge comment` → `Resolved - No Change` (`Considered - No action required`); never enters `Applied` or `Published`.

- When your account has permission (such as a Work Group Co-Chair for issues assigned to your group), permitted transition buttons appear right on the issue—opening a guided form pre-populated for that transition (for example, **Triage**, **Propose disposition** / **Edit proposal**, **Correct disposition**, or **Apply**).
- **Ballots (`/ballots`):** Open **Ballots** in the top navigation to explore ballot cycles, sign up, designate representatives, submit or follow ballot votes, and look up imported `BALLOT-*` feedback issues.

### Restricted Spaces & Private Form Collections

Not every HL7 artifact is public:

- **Restricted Spaces:** Workspace administrators can mark a space **Restricted** under **Manage spaces** (`/admin/spaces`), limiting read access to specific individuals, custom access groups, verified HL7 members, or all current co-chairs. Restricted spaces display a **Read-only** lock indicator when viewing.
- **Private Form Collections:** When creating or configuring a **Form collection** (`/forms`), choose **Individual submissions** and set **Who can read responses?** to **Response author and collection managers** so sensitive submissions stay private rather than visible to everyone in a public space.

---

## 5. Finding People & Affiliations (`/people`)

Open **Community** (`/community` or `/people`) to search HL7's unified directory of participants, member organizations, and Work Group leadership. *(Choose an account or sign in first if prompted.)*

![Community directory filtered to Leadership showing People and Organizations tabs, filter dropdowns, organizations, HL7 memberships, and Co-Chair roles](./guide-shots/06-people-directory.png)

- **People vs. Organizations:** Switch between the **People** and **Organizations** tabs (or click any organization name on a person's row to drill straight into everyone listed under that organization).
- **Precision Filters:** Combine free-text search with:
  - **HL7 members** checkbox
  - **Leadership** checkbox (highlights **Chair**, **Co-Chair**, and **Interim Co-Chair** roles with term end dates)
  - **All membership sources** (HL7 International and national Affiliates)
  - **All groups** (Work Groups, Management Groups, Board, TSC)
  - **All leadership roles** (Co-Chair, Chair, Affiliate Contact, etc.)
  - **Any representation** (when available to your account: *Key contacts*, *Voting representatives*, *Members through an organization*, plus *Current*, *Upcoming*, or *Former or inactive* periods)
- **Unified Person Profiles (`/people/:id`):** Click any person's name to view their complete HL7 footprint in one place—organization affiliations, current and historical leadership terms, **Meetings & talks** (meetings attended, sessions spoken at, and meeting Q&A/discussion), **Recent pages as author**, and linked issues.

---

## 6. Working Group Chair Playbook

Concrete checklists for HL7 Working Group Co-Chairs running a quarter smoothly in Stoke.

### Before a WGM Quarter

- [ ] **Check your leadership roster:** Open your space's **Pages** view (`/s/<KEY>/pages`) and click **Members & terms**. Verify every active Co-Chair and voting member has current start/end dates (current chairs and co-chairs automatically get FHIR issue workflow permissions and populate attendance rolls!).
- [ ] **Sweep the triage queue:** Open `/t/FHIR` → **No responsible group** (and your space's **Issues** tab at `/s/<KEY>/issues`), assign group responsibility, and save a **WGM Triage** shared view for your group.
- [ ] **Prep quarter agenda & minutes pages:** Press **`C` → Meeting minutes** (or use a space template), embed a **Live list** of your WG's WGM-ready issues, and insert an **Attendance** block via `/ → Attendance`.
- [ ] **Verify conference calls:** Open `/s/<KEY>/calendar` and confirm any WGM-week cancellations or schedule changes are reflected (Stoke warns you automatically when scheduling calls during WGM dates).
- [ ] **Build your personal WGM plan:** Open `/meetings/<eventId>`, filter **Tracks** to your Work Group and joint sessions, click **`+`** on every quarter you are hosting or visiting, and click **Export my agenda (.ics)**.

### Running a Live Session (WGM or Weekly Call)

- [ ] **Co-edit minutes together:** Click **Edit** on the minutes page so a Co-Chair and scribe can type simultaneously (watch the **`2 editing`** presence pill).
- [ ] **Take roll fast:** Click the **Attendance** block to mark attendees present from your space roster and add guests.
- [ ] **Record structured motions:** Click **Motion** right on the meeting-minutes toolbar (it automatically jumps to your `## Decisions` / `## Motions` section!), enter the motion, mover, seconder, vote tally, outcome, and linked issue keys.
- [ ] **Capture trackable action items:** Click **Action** on the toolbar (jumps to `## Actions` / `## Action items`), assign `@handle` and a due date so the task lands straight in the owner's **Inbox**.
- [ ] **Snap issue tables for the record:** In **Issues**, select the tickets discussed in a block vote and click **Copy snapshot** to paste a clean Markdown table pinned to the exact issue revisions voted on.
- [ ] **Transition tickets while context is fresh:** Move disposed issues through their workflow buttons right from the split-pane preview.
- [ ] **Publish before adjourning:** Click **Review changes**, check the redline diff, write a brief **Change summary** (e.g., *"Q2 joint with CDS — 6 motions recorded"*), and click **Publish**.

### Between Meetings

- [ ] **Spin up next week's minutes in one click:** Open this week's published minutes and click **Create next week's minutes** in the byline bar—Stoke carries over the series, template, parent folder, and time zone automatically.
- [ ] **Manage recurring calls:** On `/s/<KEY>/calendar`, click **Schedule call** (available to chairs/co-chairs):
  - Pick **Every week**, **Every two weeks**, **Every four weeks**, or **Monthly by weekday**, and click **Until next WGM** to stop cleanly before the next WGM week.
  - Use **Also show in** to cross-list joint calls on another Work Group's calendar without duplicating the appointment.
  - Set **Visibility** to **Co-chairs** for private co-chair planning calls or **Group members** for member-only sessions.
  - Always review the **Preview dates** step before committing; cancelling or moving a single date preserves the rest of the series.
- [ ] **Keep your roster synced from minutes:** Inside **Members & terms**, expand **Review names from minutes** and paste a published minutes URL to spot active participants to add to your roster.
- [ ] **Run surveys & sign-ups cleanly:** Press **`C` → Form collection** to gather structured feedback. Pick **Shared register** when everyone should collaborate on a living table, or **Individual submissions** + **Response author and collection managers** when answers must remain private.
- [ ] **Manage restricted spaces & access groups:** Workspace administrators can open **Account menu → Manage spaces** (`/admin/spaces`) to toggle **Public / Restricted** visibility, manage **Groups**, and inspect **Tracker rules** (`/admin/spaces?view=rules`).

---

## 7. Connecting AI Assistants & Scripts with Personal Agent Tokens

Stoke lets you bring *your own* AI assistant (Claude, ChatGPT, Codex, or custom scripts) without sending workspace data to any third-party AI service automatically.

![Bring your agent modal showing task prompt, scoped access selector set to this draft only, plain-English trust summary, expiration dropdown, and Create token & copy button](./guide-shots/08-agent-handoff.png)

### How **Bring Your Agent** Works

1. Click **Agent** on almost any screen—Home, a Space, a Wiki page, an Issue, a filtered Search, Community, or Analytics.
2. Describe what you want help with in the **Task** box (or click one of the suggested tasks).
3. Choose the **narrowest Access scope** you actually need:

| Access Option | Underlying Scope | What the Agent Can Do |
| --- | --- | --- |
| **Read only · no token** *(default)* | *(none)* | Reads public context only; no credentials are minted or copied |
| **this draft only** | `draft:<page-id>` | Reads unsaved typing and co-edits *only* that page's shared draft alongside you (its cursor marks each edit). **Publishing and discarding stay with you.** |
| **Only issue \<KEY\>** / **Only these N issues** | `issue:<id>` / `issues:<ids>` | Acts only on the specific issue(s) you selected, within your existing tracker rules |
| **Form / Space scope** | `form:<url>` / `space:<group-id>` | Limited strictly to one form's responses or one space's writable resources |
| **All issues** | `all-issues` | Reads, comments, files, and performs permitted workflow transitions across trackers you can access |
| **All my delegable permissions** | `account` | Broad delegable access across issues and public wiki drafts—**administration, voting, and publishing still stay with you** |

4. If granting write access, pick **Expires after** (**1 day**, **7 days**, or **30 days**), review the plain-English authorization summary, and click **Create token & copy**.
5. Paste the copied instructions into your AI assistant. Every write your assistant makes is recorded in FHIR `Provenance` and visibly attributed as authored by you *via* that agent.

### Viewing & Revoking Tokens

Click the **terminal icon** in the top navigation bar—or open **Account menu → Agent access** (`/agents`)—to see every active token, its exact scope, last-used timestamp, and expiration date. Click **Revoke** beside any token to cut off access immediately.

### Quick `curl` / FHIR R4 Example (For Developers & Scripts)

Stoke exposes standard FHIR R4 endpoints under `/fhir/` plus self-documenting guides at `/llms.txt` and `/llms-full.txt`. Pass your personal bearer token (`jft_…`) in the `Authorization` header:

```sh
# 1. Read the short agent guide (no token needed)
curl -s https://stoke.fhir.me/llms.txt

# 2. Search the 5 most recently updated FHIR issues
curl -s -H "Authorization: Bearer $STOKE_TOKEN" \
  "https://stoke.fhir.me/fhir/Task?group-identifier=FHIR&_sort=-_lastUpdated&_count=5"

# 3. Read a wiki page's live shared draft (with a draft:<page-id> token)
curl -s -H "Authorization: Bearer $STOKE_TOKEN" \
  "https://stoke.fhir.me/fhir/Composition/<page-id>/\$edit-draft"
```

> **Security tip:** Treat agent tokens like passwords. Keep them out of shared Slack/Zulip channels, commit histories, and URL query strings, and revoke short-lived tokens at `/agents` once a task is done.

---

## 8. Quick Reference & Tips

### Keyboard Shortcuts

| Where | Key | Action |
| --- | --- | --- |
| **Anywhere** | `Ctrl+K` / `⌘K` or `/` | Focus **Search Stoke** |
| **Anywhere** | `C` | Open **Create** menu (Issue, Page, Meeting minutes, Form) |
| **Anywhere** | `?` | Open **Shortcuts** help dialog |
| **Inside a Space** | `[` | Toggle (collapse/expand) the left page-tree rail |
| **Issues Workbench** | `J` / `K` (or `↓` / `↑`) | Move between issue rows |
| **Issues Workbench** | `Enter` | Open focused issue in the split preview pane |
| **Issues Workbench** | `X` or `Space` | Select / deselect focused issue (`Shift`-click for a range) |
| **Conference Calls** | `T` | Jump to **Today** |
| **Conference Calls** | `←` / `→` | Step to previous / next date range |
| **Meeting Session Page** | `a` | Toggle session in **My agenda** |
| **Wiki Editor (Write mode)** | `/` (on an empty line) | Open the **Insert** block menu |
| **Wiki Editor** | `Ctrl+B` / `⌘B`, `Ctrl+I` / `⌘I`, `Ctrl+K` / `⌘K` | **Bold**, *Italic*, Insert/Edit link |
| **Wiki Editor** | `Ctrl+S` / `⌘S` | Checkpoint / save draft immediately |
| **Wiki Editor** | `Ctrl+Z` / `⌘Z`, `Ctrl+Y` / `⌘Y` | Collaborative Undo / Redo (affects only your own edits!) |

### URL Cheatsheet

| URL Pattern | Destination |
| --- | --- |
| `/` | Home (**My work** / HL7 workspace) |
| `/meetings` | All HL7 WGMs, Connectathons & DevDays |
| `/meetings/:eventId` | Specific meeting Agenda (e.g., `/meetings/septw_202609`) |
| `/calendar` | All HL7 Conference Calls |
| `/s/:spaceKey/calendar` | Conference Calls for one Work Group (e.g., `/s/FHIRI/calendar`) |
| `/spaces` | Space directory |
| `/s/:spaceKey` | Space home page (e.g., `/s/FHIRI`, `/s/FHIR`, `/s/OO`) |
| `/s/:spaceKey/pages` | Full page tree, label filter, Templates & Archived pages for a space |
| `/s/:spaceKey/issues` | Issues scoped to a Work Group space |
| `/pages/:pageId` | Published wiki page (append `/edit` for the shared draft) |
| `/issues` | Global Issues workbench |
| `/t/:trackerKey` | Specific tracker (e.g., `/t/FHIR`, `/t/CDA`, `/t/UP`, `/t/PSS`, `/t/HTA`) |
| `/browse/:issueKey` | Direct permalink to one issue (e.g., `/browse/FHIR-60140`) |
| `/ballots` | Ballot signup, feedback & voting |
| `/community` or `/people` | Community directory (People & Organizations) |
| `/people/:personId` | Individual participant profile |
| `/forms` | Structured pages, collections & form templates |
| `/inbox` | Personal Inbox (*My work*, *Requests*, *Mentions*) |
| `/analytics` | Activity & FHIR issue dashboards |
| `/agents` | Personal Agent access tokens |
| `/guide` (or `/help`) | Illustrated Stoke User Guide |
| `/llms.txt` & `/llms-full.txt` | Machine- and human-readable agent/API guides |

### Mobile & Foldable Device Tips

- **Dark / Light Mode:** Open the account menu (top right) and click **Dark appearance** or **Light appearance**—great for dim WGM ballrooms.
- **Android Calendar Import:** When exporting a single conference call on Android, choose **Download .ics** rather than the Google Calendar web compose link so all event fields stay intact.
- **Keep Writing on Spotty Wi-Fi:** If the wiki status pill switches to **Offline**, keep typing—your edits stay cached locally and sync cleanly when your signal returns.

### Troubleshooting

- **"Community says *Choose an account to view Community*"** — The Community directory requires an active identity. Click **Choose an account to view Community** (or **Choose account** in the top-right bar) to pick a demo account or sign in with GitHub.
- **"My WGM agenda isn't showing on my laptop after I built it on my phone"** — If you built **My agenda** without signing in, picks are stored locally in that browser. Sign in with the same account on both devices (or click **Export my agenda (.ics)** to move your schedule to your calendar app).
- **"Review changes says *The page or draft changed*"** — A co-editor saved or published while your review dialog was open. Click **Review latest changes** to refresh the redline diff, verify the combined edits, and then click **Publish**.
- **"A page shows *Read-only* and has no Edit button"** — That page belongs to a **Restricted** space. Check access with a space manager or workspace administrator at `/admin/spaces`.
- **"My subscribed `.ics` calendar feed stopped updating"** — Calendar apps poll feeds on their own schedule (sometimes every few hours), and feeds stop permanently if revoked or replaced. Open **Conference Calls → Calendar apps → Manage feeds and saved views** to verify the feed is still **Feed active** or generate a fresh link.
