# Tasks App — Behavioural Spec

**Last updated:** 2026-12-28 (board reload causes, resync diagnostics and by-id reconciliation, task 19690ed8)
**Original design:** `docs/designs/tasks/SPEC.md` (Mowgli/Pulse v12)
**System doc:** `docs/systems/tasks.md`

This spec describes what the tasks app does and what behaviour is expected. Update it when a feature changes user-visible flows. Each flow should have corresponding e2e coverage in `test/e2e/`.

---

## Overview

A focused task management surface for Tom and the agent team. Supports capturing, prioritising, and progressing work through a backlog list and a Kanban board. Tasks move through statuses: `todo → ready → doing → acceptance → done`, with soft archive.

---

## Flows

### 0. Authenticate before task data loads
1. The app boots under the existing Sindustries Clerk identity pool and mounts no board or task-fetch effects until both Clerk and the Tasks API allowlist check succeed.
2. Signed-out standalone visitors round-trip through the existing Clerk primary sign-in URL and return to the original Tasks URL. There is no sign-up route or CTA.
3. When embedded by Mission Control, Tasks acts as a Clerk satellite with auto-sync and recognizes the existing primary session without a second sign-in prompt.
4. A valid Clerk identity outside the server-side product allowlist sees “Not authorized” and no task UI. Access is keyed by immutable Clerk user ID, never email.
5. Every Tasks API browser request obtains a fresh Clerk session token and sends it as `Authorization: Bearer`; the app does not persist JWTs itself.
6. Verification: `src/auth/AuthBoundary.test.jsx`, `src/tasksApi.test.ts`, and `src/embeddingPolicy.test.js`. The real primary/satellite and standalone redirect round trips require deployed staging because local origins cannot reproduce Clerk's configured domain handshake.

### 1. Create a task
1. User clicks "New Task"
2. Title is required; priority, description, assignee, due date, and tags are optional
3. Task appears in the backlog at the correct priority position immediately
4. A toast confirms creation
5. A `code` or `feature` task must declare its acceptance criteria: the Tasks API rejects a description that declares none with `AC_SECTION_MISSING`, and the create surfaces the API's own message in the error toast instead of a generic failure. Leaving the description box empty on a `code`/`feature` task is the same rejection — the API treats an absent description as a task that declares no criteria. `research`, `content` and untyped tasks are exempt, and the create form's default type (untyped) is therefore unaffected (task `14c91c63`).

### 2. View and edit a task
1. User clicks a task card to expand it inline (accordion)
2. User can edit all fields inline
3. The rendered description classifies every click before acting on it, so an interaction target is never mistaken for an edit trigger:
   - A click on a checkbox toggles that acceptance criterion; the state persists immediately.
   - A click on an acceptance-criteria **row** (the criterion's text) toggles that criterion — the row is a hit target, not an edit trigger.
   - A click on a URL opens the link (Cmd/Ctrl-click opens it in a new tab) and never enters inline text edit mode; the browser default is never cancelled, so native navigation survives.
   - A click on any other description text enters inline text edit mode.
   - An explicit "Edit" control in the description header always enters inline text edit mode, and becomes "Done" while editing.
   - The classification is scoped to the rendered description: a click is matched against the markdown it sits in, not against ancestor elements of the surrounding page.
4. Rendered markdown description content wraps within the task card instead of overflowing horizontally
5. **Card containment is a guarantee, not a convention.** A task card never extends beyond the width of its board column — not its layout box, and not the pixels it paints. It holds for every task and every card state (collapsed, expanded/editing) at desktop and narrower responsive widths, whatever content the task carries: long titles, URLs, branch names, acceptance criteria and workstream text all wrap or stay contained inside the card, and the card itself never bleeds into the neighbouring lane. The guarantee is class-level: it is a property of the board's layout, never a rule keyed to one task, one title or one content length.
5. User can navigate to a full-screen detail view via explicit action
6. Changes persist on save
7. An **Approvals** sub-section renders one row per required approval type for the task's type (`spec`, `tech_design`, `qa_agent`, `accepted`):
   - An unchecked checkbox approves through structured `POST /tasks/:id/approvals` with `{ type }`; a checked checkbox revokes through `DELETE /tasks/:id/approvals/:type`.
   - The browser includes its Clerk bearer and never supplies an approval owner; the API derives ownership from the allowlisted authenticated principal.
   - Tasks are not readable while signed out. The old inline username/password form and cookie logout are removed; the current Clerk-mapped actor is shown beside Approvals.
   - Each row updates optimistically and only the mutating row is disabled. A failed mutation rolls that row back and exposes an accessible row-level error; success refreshes the parent task to reconcile approvals and audit comments.
   - Archived and done tasks have immutable approval controls.
   - Checkbox checked = `approved`; unchecked = `pending` or `revoked` (state is distinguished by avatar opacity / strike-through rather than inline text).
   - Editing the TEXT of an acceptance criterion automatically revokes the structured `spec`, `tech_design`, `qa_agent` and `accepted` approvals and records the change in task history; each of those approvals must be granted again after the revised scope is reviewed. The trigger is the acceptance-criteria TEXT: ticking a checkbox or toggling the retired marker changes nothing, and a task whose acceptance criteria do not parse has no binding and is never revoked (task `7ef87027`).
   - Owner display name and timestamp remain in the `aria-label` / hover tooltip so the visual stays uncluttered.
   - The required-approvals list is fetched from `GET /task-types/:type/required-approvals` when a `taskType` is set; if none are required the section shows a friendly empty state.
   - When the task has no `taskType` set yet, the section shows a placeholder asking the user to select one.
   - Fetch errors render an inline error message and do not crash the editor.
   - **The `qa_agent` row offers a human override to Tom only** (task `6e0bd691`). On an unapproved QA row, an actor whose session identity is exactly Tom sees a **Request human override** action in place of the ordinary QA grant checkbox; every other actor (Quinn, Ash, an unknown session) sees no such action. The ordinary grant checkbox is not offered to Tom on an unapproved row because the API refuses a bare `qa_agent` grant without an attestation (`409 QA_EVIDENCE_GATE_BLOCKED`) — an enabled control that can only fail is not offered. The action opens a modal that requires a non-empty reason (1,000-character cap, mirroring the API). The modal states that the request is recorded but is **not** an approval until the delivery workflow seals it against the task's live PR, and warns that the reason is stored permanently as a task comment. A pending request shows its requester, time and reason, and withdraws the action until it resolves. A granted QA row labels its source (`attested` / `human override`). The REVOKE path is unchanged: a granted row still renders its checkbox.

### 3. Move a task through the board
1. User drags a task card between Kanban columns (desktop)
2. On mobile, user changes status via dropdown in the detail view
3. `statusChangedAt` is recorded on each transition
4. Moving to `done` records `completedAt`; moving away from `done` clears it
5. Two transitions are rejected by the API when an approval prerequisite is unmet: `doing` → `acceptance` requires a granted `qa_agent` approval, and `acceptance` → `done` requires a granted `accepted` approval. The API answers `409 Conflict` with a stable code (`QA_APPROVAL_REQUIRED`, `QA_APPROVAL_REVOKED`, `ACCEPTANCE_APPROVAL_REQUIRED`) and leaves the task unchanged. The board surfaces the API's error message and the card stays in its original column.

### 4. Filter the backlog
1. User applies filters: status, priority, assignee, tag, due date range, text search
2. Text search matches a case-insensitive substring of the title or the description, and additionally matches a task when the search term is that task's complete UUID (app wiring covered by `apps/tasks/test/e2e/task-search.spec.js`)
3. List updates to show matching tasks only
4. Filter state is preserved in URL query parameters
5. No ownership filter is applied on load. The backlog opens on the normal active task set, including tasks that have no workflow gate or attention-owner handoff. `MY GATES` and `NEEDS MY ATTENTION` are explicit, user-selected filters only — silently defaulting either one hides ordinary work from signed-in users on first load.

### 5. Assign a task
1. User selects an assignee from a dropdown of reserved values (Tom, Quinn, Rowan, Lox, Ivy)
2. Assignee is stored and displayed on task cards
3. Task cards render the assignee's display name (e.g. "Quinn") in the avatar aria-label and any visible assignee text, falling back to the trimmed raw assignee when the id is not in the reserved set
4. Task cards show the assignee's avatar image when one is set, with a graceful fallback to the existing first-letter rendering when the avatar is unset or the asset fails to load

### 6. Add and filter by priority
1. Task priority is one of: low, medium, high, urgent (default: medium)
2. Backlog list is sorted by priority descending
3. User can filter to a specific priority level

### 7. Archive a task
1. User archives from expanded card or detail view
2. Task disappears from all main views immediately
3. A toast with an Undo option appears for 5 seconds
4. User can toggle "Show Archived" to see archived tasks (visually distinct)

### 8. Task dependencies
1. User can mark a task as blocked by another task
2. Blocked tasks are visually flagged in list and board views
3. Dependency links open the blocking task

### 9. Workflow-gate ownership and attention owners (data surface — WS1)
WS1 introduces the data shape only; the stacked avatar rendering and
detail-view composer land in WS3.

1. Task responses include `workflowGates` (derived view of outstanding /
   approved structured gates), `attentionOwners` (ordered action/escalation role slots; intra-tier repeats preserved, cross-tier case-insensitive duplicates collapsed), and `attentionOwnerDetails` (full audit rows). The existing `Blocked` indicator, `dependencyBlocked`, and
   `blockedBy` dependency references remain unchanged.
2. The detail view surfaces each plane in its own labelled section:
   delivery assignee, outstanding workflow gates with their configured
   owner and state, dependencies, the existing `Blocked` indicator, and
   exceptional attention requests with the per-row `note` and `addedBy`.
   Each section has its own heading and accessibility label so the
   planes stay distinguishable for screen readers.
3. The backlog filter affordances expose two new filter chips:
   "My outstanding gates" (issues `?workflowGateOwner=<self>`) and
   "Needs my attention" (issues `?attentionOwner=<self>`). Both filters
   combine via AND with the existing status/priority/assignee filters
   and persist in the URL query string. Both are opt-in: the backlog applies
   neither on load, so a signed-in user sees every active task until they
   select a chip.
4. PATCH affordances for attention owners expose a clearly named
   "Attention needed from" editor (not "Blocked by"). Replacing the
   list replaces the full set; clearing all rows leaves every other
   task field untouched. Removing one row only removes that row.
5. No UI affordance should generate an attention request when an
   explicit workflow gate already represents the action. When a user
   opens a structured approval (spec / tech_design / qa_agent / accepted), the
   approval-row UX is the only path; the attention-editor UX never
   surfaces for the same action.

### Flows

- **Manage attention owners** (added with task `91864257`): a task editor
  panel renders one row per `attentionOwnerDetails` entry with inline
  edit, move up / move down, and remove controls. An "Add attention
  owner" composer requires both owner and reason before submit enables.
  The panel mounts from `TaskEditor` under the "Attention owners" heading
  and from `TaskDetailDrawer` as a read-only summary. It remains visible
  for tasks with no attention rows so an authorized user can add the first
  escalation request with its required reason.
- **Resolve my blocker** (added with task `91864257`): the same panel
  renders a "Resolve my blocker" button only for the authenticated
  top-of-stack actor (or Tom/Quinn override). The button posts to
  `/tasks/:id/attention-owners/self-resolve`, removes only the current
  top row, and toasts "Top is now <next owner>".

### Screens

- `AttentionOwnersPanel` (added with task `91864257`) is a new section in
  the task editor that lists ordered attention owners, supports
  add-with-reason, inline edit, move, and remove. The stacked avatar
  group surfaces `data-reason` per attention row so the detail view can
  render the per-row reason inline.

### 10. Discovery queue: ownership filters and default landing view (WS2)
WS2 wires the WS1 data surface into the backlog view so normal handoffs
are routed through explicit workflow gates rather than the generic
`Blocked` indicator. The stacked avatar rendering and detail-view
composer for the new planes land in WS3.

1. The backlog exposes two ownership filter chips:
   * "My outstanding gates" — toggles `?workflowGateOwner=<self>` to
     surface tasks where the signed-in user owns an outstanding
     structured gate (spec / tech_design / qa_agent / accepted).
   * "Needs my attention" — toggles `?attentionOwner=<self>` to surface
     tasks with an exceptional / unmodelled attention request for the
     signed-in user, visually labelled as exceptional so it never
     masquerades as a normal handoff.
   Both chips are disabled for anonymous sessions (no `<self>` to
   resolve) and combine via AND with the existing filters. Toggling
   either chip off clears its respective filter value.
2. Default landing view shifts from "Status: Open" to
   `?workflowGateOwner=<self>` for signed-in users on first mount of
   the backlog view. This is the normal handoff surface; explicit
   `Blocked` and `dependencyBlocked` indicators remain visible and
   backward compatible. Once applied, the user's explicit filter
   choices persist — toggling the chip off or clearing the filter is
   sticky for the session.
3. The chips do not create or imply a `TaskAttentionOwner` row for a
   gate-owned action. When an outstanding workflow gate already names
   the signed-in user, the gate is surfaced through the "My outstanding
   gates" chip; the attention-editor UX never duplicates that signal.
4. Anonymous users see no default and the chips render in a disabled
   state with a "Sign in to use this filter" tooltip. The existing
   Status / Priority / Assignee / TaskType / Tag filters remain
   available regardless of session state.

### 11. Stacked avatar group on task cards (WS3)
WS3 wires the WS1 data surface into a stacked avatar group on every
task card. The stacked group replaces the previous single-assignee
view *for ownership signals* while preserving the single-assignee
`Avatar` for backward compatibility. The detail-view composer for the
new planes is scoped separately.

1. Each task card renders a `StackedAvatarGroup` next to the existing
   single-assignee `Avatar` in `TaskCardSummary`. The single-assignee
   `Avatar` is preserved for backward compatibility — removing it is
   a separate follow-up. The stacked group is informational only and
   never owns focus or click behaviour; clicks continue to route to
   the task title.
2. Layer order on the card is fixed and stable:
   * **Layer 1 — attention owners.** Explicit `position` order matches the
     mapper output; position 0 is the current actor exposed to the task and
     is the strongest visual layer. Empty attention owners are allowed; the
     remaining layers still render.
   * **Layer 2 — outstanding workflow-gate owners.** Only gates with
     `state: "outstanding"` are included. Approved gates are excluded
     so the stack never re-shows a gate that has already been
     satisfied. Gate order matches the mapper's policy-defined order.
     The board renders this layer straight from the payload it
     receives: a gate the API reports as dormant (delivery evidence
     still outstanding) is not in the payload, so no gate layer is
     drawn for it.
   * **Layer 3 — delivery assignee** (the `task.assignee` field). The
     delivery avatar remains visible as context but never obscures the current
     attention owner. Empty `assignee` is allowed.
3. Every role slot remains visible, including repeated people. Stable keys combine role, position, and a case-insensitive trimmed owner string; duplicates are never collapsed because order communicates escalation. The
   `findAssigneeUser` lookup uses the original (un-normalised)
   `owner` string so display name and avatar asset still resolve
   correctly for the visible entry.
4. Accessibility labels per role are stable wording:
   * `delivery assignee <DisplayName>`
   * `workflow-gate owner <DisplayName>`
   * `attention owner <DisplayName>`
   When a person wears multiple hats, each role slot has its own label so assistive technology receives the same ordered responsibility stack, with the current attention owner announced first when present. The container wraps the stack in
   `role="group"` with an `aria-label` that lists every visible
   owner using the same wording, comma-separated.
5. Stable data attributes on each visible avatar span:
   * `data-role` — one of `delivery` / `workflow-gate` / `attention`.
   * `data-owner-key` — the normalised owner key (case-insensitive
     trimmed string). The task-details surface and any future
     analytics rely on these attributes as the contract; parsing the
     `aria-label` to recover the role is explicitly not supported.
6. Overflow rendering: when the visible layer count exceeds
   `maxVisible` (default **4**), the trailing avatars are replaced by
   a single `+N` chip whose `aria-label` is `N more owner` (singular)
   or `N more owners` (plural). `+1` always renders; the chip never
   appears when the visible count is already at or below `maxVisible`.
7. Empty case: a task with no delivery assignee, no outstanding
   workflow gates, and no attention owners renders **no** stacked
   avatar group (the component returns `null`). The single-assignee
   `Avatar` in `TaskCardSummary` still renders when only
   `task.assignee` is set but the other layers are empty — those are
   the cases the WS3 change is deliberately a no-op for.

### 12. Live task updates (SSE with polling fallback)

The board receives task-change notifications over a Server-Sent Events
connection to the Tasks API and refreshes only the affected tasks. The stream
is a **notification channel** only: the server's HTTP responses remain the
source of truth for task content, and a notification says *which* task ids
changed.

1. The client opens one authenticated connection to `GET /api/v1/tasks/stream`
   using the same bearer credential as the rest of the Tasks API. The
   connection is made with `fetch` and a streamed body, not `EventSource`, so
   the `Authorization` header survives and no token lands in a URL or an
   access log.
2. The first frame is always `hello`. It carries the server's current cursor
   and is the client's proof that the stream is live.
3. A `task-change` frame carries the changed task ids. The client refreshes
   **only** those tasks — the full list is not re-downloaded. Changes to tasks
   the client is not currently showing are still delivered, so a filtered
   board still converges.
4. A `resync` frame means the client cannot catch up incrementally (the
   cursor expired, the client overflowed its pending buffer, or the client
   fell behind the grace window). The client reloads the full task list once
   and continues from the new cursor.
5. Reconnect: when the connection drops, the client reconnects with backoff
   and sends the last cursor it saw as `Last-Event-ID`, so the server replays
   what it missed. The backoff grows to a cap and the client never
   reconnects in a tight loop.
6. Fallback: when the stream is unavailable (the endpoint errors, the
   connection cannot be established, or the server answers `503`), the client
   falls back to **conditional polling at 30 seconds** — slower than the
   pre-stream 3-second poll, so a degraded API is not hammered. The fallback
   poll is a conditional read: it sends the validator it holds and a `304`
   keeps the rows it already has. The client keeps trying to establish the
   stream in the background and returns to live updates once the stream is
   healthy again.
7. Hidden-tab suppression is preserved: while the tab is hidden the client
   does not refresh, whether the update arrived on the stream or through the
   fallback poll. When the tab becomes visible again the client catches up (a
   targeted refresh for the ids it saw, or a full reload after a `resync`).
8. Unsaved edits are never overwritten: a task the user is editing (it has an
   unsaved draft) keeps the user's edit. A stream-triggered refresh never
   replaces in-progress draft content, and the board keeps showing the user's
   unsaved values for that task until the draft is saved or cleared.
9. The connection is closed when the board unmounts. The client holds at most
   one stream connection at a time; a reconnect never leaves a second
   connection open.
10. Every reload the board performs is labelled with a **cause** — `initial`,
    `mutation`, `poll`, `fallback-poll`, `window-focus`, `tab-visible`,
    `stream-resync` or `stream-overflow` — and the `resync` frame's `reason`
    and `cursor` are kept instead of being discarded. Before this, all six
    reload call sites were indistinguishable from the viewer's seat and the
    server's reason never left the frame, so "the board refreshes randomly"
    could not be answered.
11. The board keeps the last 50 reload events (timestamp, cause and detail)
    and the **Copy diagnostics** button puts them on the clipboard as a
    timestamped trace. The server logs every `resync` it sends with the same
    reason and cursor, so the client trace and the server log correlate on
    the cursor.
12. A background catch-up reconciles **by id** over the rows already on the
    board instead of replacing the whole task array. A row that is still on
    the board keeps its position, so a write to an unrelated task cannot move
    the card the viewer is reading; a card moves when its own content
    changed. A row that is unchanged keeps its **object identity**, so it is
    not re-created under the viewer. When nothing changed the previous array
    is returned unchanged and the board does not re-render at all.
13. A background catch-up also leaves the **reading position** alone. The
    board anchors on the topmost card still visible in the viewport; if the
    content above that card changed height (a card above was archived, or a
    card above changed its own fields and moved column), the board scrolls
    by the difference so the anchored card stays exactly where the viewer
    left it. The anchor is only honoured while the viewer has not scrolled
    since it was captured, and a user-initiated reload (the initial load, a
    mutation) keeps its existing behaviour — including the deliberate scroll
    to a task card after a save.
14. The `resync` frame can be captured **on demand, without a viewer**.
    `scripts/capture-resync-repro.mjs` connects to the stream the way the
    board does — same endpoint, same `Last-Event-ID` resume header — and
    records the first `resync` frame: the reason the server names, the
    cursor it wants the client to resume from, and a timestamp. The capture
    is the evidence a client-side trace cannot produce on its own: the board's
    trace only records a cause *after* the server has sent a frame, so a
    trigger that never reached the browser left no record at all.
15. The **fallback-interval poll** — the other trigger AC1 names — is its
    own labelled cause, and the stream's lifecycle is part of the trace.
    When the stream cannot be established the board polls on the fallback
    interval with **no server frame involved**, so the reload is recorded
    as `fallback-poll` (with the interval that drove it and the stream
    status at the time) instead of the ordinary `poll`. The trace also
    records the stream's transitions (`stream-status`: `live`, `fallback`,
    `idle`), so a trace of steady reloads says whether the stream was up.
    The internal `connecting` retry state is not recorded: a fallback board
    retries forever and the churn would push the reload events out of the
    bounded trace.

    That label holds for the whole time the stream is down, **including
    while a reconnect attempt is in flight**. `connecting` is a retry state
    INSIDE the fallback window, not a way out of it, so a poll that fires
    during such an attempt is still the fallback-interval poll — the board
    is polling because the stream is not live. The board latches the
    fallback state, and the reload entry carries `streamDown` so a trace
    says which of the two it was.

Verification: `src/useTasks.diagnostics.test.js` (`useTasks board
diagnostics`, `reconcileTaskRows`, `formatDiagnostics`) and
`src/utils/scrollAnchor.test.js` (`pickAnchorCard`, `captureScrollAnchor`,
`restoreScrollAnchor`) and `src/utils/resyncCapture.test.js`
(`parseSseFrames`, `captureResyncFrame`) and
`test/e2e/board-background-catch-up.spec.js` (the poll-triggered
catch-up, on the running board).

### 13. Bounded list summary and conditional read

The board does not download the whole task contract on every poll. The list
route returns a **bounded summary** — exactly the fields a board row renders
— and the detail arrives when a card is opened. This is the client half of
the contract documented in `docs/systems/tasks.md` § *List summary and
conditional read* (task `f597a4a3`).

1. A board row is typed as the summary contract (`TaskSummary`), and the
   detail contract (`TaskDetail`) is a separate type. Reaching for a
   detail-only field on a row is a compile error, not an `undefined` at
   runtime.
2. The list row carries no `description`, comment thread, approval history,
   dependency history, or attention-owner audit rows. It does carry the compact
   card projection: `dependencyBlocked`, ordered `attentionOwners` names, and
   current derived `workflowGates`. A fresh collapsed card therefore has the
   same blocked styling and complete role avatar stack as its hydrated form.
3. Opening a card fetches `GET /tasks/:id` and **hydrates** the row with the
   detail. The editor opens only after the detail has landed, and shows a
   short "Loading task..." state while it is in flight. Editing a row whose
   detail had not loaded could otherwise write an empty description over the
   stored one.
4. Opening a card preserves the compact card fields while adding editor-only
   detail. A later list refresh overwrites those compact fields even when a
   detail row is cached, so relation-only changes cannot leave stale blocked
   styling or owner/gate avatars on a previously opened card. If an older
   detail request finishes after a newer list request started, the current
   summary-owned fields win while the editor-only detail still hydrates.
5. The client keeps one entity tag per normalised query and sends it back as
   `If-None-Match`. A `304` keeps the rows exactly as they are: the same
   array identity, no re-render, and no loading flash. Background polls never
   touch the board's loading state; the initial load and a user-requested
   refresh still do.
6. The cached validators are dropped when the authenticated principal
   changes, so a validator never crosses an authorisation boundary.
7. The visible board polls at **30 seconds** (was 3 seconds) and the degraded
   stream-fallback path polls at 30 seconds too (was 10 seconds).
8. A list refresh never strips the fields the open editor needs: the detail
   of every opened task is cached and merged over the summary row.
9. A hydrated detail may contain hundreds of Markdown comments, but opening it
   must not eagerly parse and mount the entire history. The editor renders the
   20 newest comments first, keeps the total comment count visible, and reveals
   older comments in pages of 20 on request. Switching tasks resets the window
   before the new task renders, so a previously expanded history cannot make the
   next task pay an unbounded one-frame render cost.

### 14. Phone board layout: one status column per screen (3ce7d26e)
At phone widths the Kanban board is a horizontal strip of status columns,
one column per screen, with a readable card inside it. This is a
behavioural contract, not an implementation note: it holds for every task,
every card state and every content length.

1. At phone widths each status column occupies the available viewport width
   or slightly less, with a consistent gutter between columns and the next
   column visibly peeking, so the board reads as a sequence of columns
   rather than a squeezed desktop grid.
2. Horizontal navigation between columns is snapped: when a swipe finishes,
   the status column snaps neatly into place, and one swipe advances
   exactly one column.
3. The board is the only horizontal scrolling surface at phone widths. The
   board's wrapper cannot become a second scroller, and the board never
   causes page-level horizontal overflow: everything outside the board
   scrolls vertically.
4. The filter row and the fixed bottom navigation remain usable at phone
   widths and never obscure card content.
5. Card content is legible at phone widths:
   * The priority badge and every tag stay on **one line**. A tag that does
     not fit truncates with an ellipsis instead of breaking into a vertical
     strip of single letters, and the tag's full text stays reachable from the
     badge on hover (desktop) or in the task detail view (touch devices).
   * A badge never paints outside its card. Truncation is the worst case,
     never overflow.
   * Below 300px of card content width the card footer is **two rows** — tags
     above, then avatars, date and identifier — because the metadata row
     cannot share a row with the tags when the card is that narrow. The
     footer follows the *card's* width rather than the viewport's: a card's
     width depends on its column, on how many statuses are selected and on
     the viewport, so a viewport rule alone cannot express it.
6. Card metadata has a fixed hierarchy: avatars, then the date, then the
   identifier. The identifier is the trailing affordance because it is the
   least frequently read item.
7. Layouts wider than 768px are unchanged. The narrow-layout breakpoint is
   inclusive, so a 768px-wide tablet or embedded panel gets the same snapped
   strip as a phone; wider tablet and desktop boards keep the desktop grid.
   The board card's badge truncation applies at any width, because a narrow card can arise
   on a desktop board too. The backlog (list) view's badge rendering is
   unchanged.

---

## E2e coverage

| Flow | Spec file |
|---|---|
| Summary/detail parity, cold-load blocked/avatar parity, relation-only refresh, the `304` background poll, a draft that survives revalidation, and representative payload size | `test/e2e/card-projection-cold-load.spec.js`, `test/e2e/summary-conditional-read.spec.js` |
| Create task, move to doing, archive | `test/e2e/happy-path.spec.js` |
| Create-flow acceptance-criteria gate (a `code`/`feature` task that declares no acceptance criteria is rejected, and the API's own `AC_SECTION_MISSING` message reaches the error toast; one canonical `- [ ] AC<n>: <outcome>` line is accepted; `research`, `content` and untyped tasks are exempt) | `test/e2e/ac-section-missing.spec.js` |
| Rejected status transition (the board surfaces the API's error message and the card stays in its original column) | `test/e2e/board-rejection.spec.js` |
| Assignee dropdown (reserved values) | `test/e2e/assignee-dropdown.spec.js` |
| Filter by assignee | `test/e2e/assignee-filter.spec.js` |
| Task dependencies UI | `test/e2e/dependency-ui.spec.js` |
| Markdown checkbox toggle + description wrapping | `apps/tasks/src/components/TaskEditor.test.jsx`, `apps/tasks/src/utils/markdown.test.js` |
| Task card containment (a card and its content stay inside the board column, collapsed and expanded, at desktop and narrow widths, with long content on every card surface) | `test/e2e/card-overflow.spec.js` |
| Phone and narrow-panel board layout (snapped status columns, one-line ellipsis labels, footer hierarchy, filters, fixed navigation, and page containment at 320/375/390/430/768/1024px) | `test/e2e/board-mobile-layout.spec.js` |
| Description hit targets (AC row toggles, modifier-click opens the URL, plain text still edits) | `apps/tasks/src/components/MarkdownContent.test.jsx`, `apps/tasks/src/components/TaskEditor.test.jsx`, `apps/tasks/test/e2e/description-edit-targets.spec.js` |
| Filter by priority | `test/e2e/priority-filter.spec.js` |
| Backlog default view — no ownership filter on load; `MY GATES` / `NEEDS MY ATTENTION` apply only when explicitly selected | `apps/tasks/src/App.test.jsx` (`default backlog view`) |
| Clerk gate, unauthorized state, bearer client, and no password UI | `apps/tasks/src/auth/AuthBoundary.test.jsx`, `apps/tasks/src/tasksApi.test.ts`, `apps/tasks/src/components/ApprovalsSection.test.jsx`; deployed-staging verification for real primary/satellite and standalone round trips |
| Approvals sub-section (current actor, optimistic approve/revoke, per-row pending + rollback errors, immutable states, avatars/tooltips, empty states) | `apps/tasks/src/components/ApprovalsSection.test.jsx`, `apps/tasks/src/tasksApi.test.ts`, `apps/tasks/test/e2e/approval-checkboxes.spec.js` |

---

## Data model (summary)

| Field | Type | Notes |
|---|---|---|
| id | UUID | PK |
| title | String | Required |
| description | Text | Nullable, markdown rendered |
| status | Enum | todo, ready, doing, acceptance, done |
| statusChangedAt | Timestamp | Updated on every status change |
| priority | Enum | low, medium, high, urgent |
| dueAt | Timestamp | Nullable |
| completedAt | Timestamp | Set when status → done, cleared on transition away |
| assignee | Enum | Tom, Quinn, Rowan, Lox, Ivy |

The list of reserved assignees and their display metadata (id → display name, optional avatar) lives in `apps/tasks/src/users/assignees.js`. v1 ships with no avatar image files in the repo; adding real avatar assets is a separate follow-up task.
| archivedAt | Timestamp | Soft delete |
| tags | String[] | Ad-hoc, case-insensitive unique |
| blockedBy | UUID[] | Dependency references |
| approvals | TaskApproval[] | Native approvals owned by the tasks-api (see `services/tasks-api/SPEC.md` for the authoritative schema). The Tasks UI mutates this collection only through the structured authenticated approval endpoints and then refreshes the task. |
| workflowGates | `{ type, owner, state }[]` | Derived view of the one exact current-stage required approval for the task's `taskType` (`open → spec`, `ready → tech_design`, `doing → qa_agent`, `acceptance → accepted`) while it is outstanding. Used for normal gate discovery and card rendering; never persisted into `attentionOwners`. Derived on detail and as a compact card field in the bounded list projection, so a cold-loaded collapsed card renders the same current gate layer without shipping approval history. A `qa_agent` gate that is dormant (delivery evidence still outstanding) is absent from the detail payload too. The "My outstanding gates" filter still derives the same gates server-side, so it returns the same set the board shows. |
| attentionOwners | `string[]` | Ordered explicit attention/escalation role slots. Index 0 wins when present; later entries are dormant escalation targets and repeated names are intentional. Quinn is the exceptional runtime/unblocker escalation. Empty means the queue/card derives the current workflow-gate owner, then falls back to the delivery assignee. |
| attentionOwnerDetails | `{ id, owner, position, addedBy, note, createdAt }[]` | Full audit rows for `attentionOwners`. Preserves order and per-row context for detail UI. |
