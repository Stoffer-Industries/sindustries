---
status: draft
task_id: 19690ed8-f234-4db2-afae-75390ecf4396
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Stop the Tasks board from visibly jumping while it is being watched

## Product intent summary

No brain product spec exists for this bug; the requirement is Tom's report (Telegram, 2026-12-27):

> "There's a bug with that Tasks board, just refreshing, randomly. usually seems to be when I am viewing tasks."

Read literally, the board *refreshes itself* while nobody asked it to, and the refresh is most visible to a person who is looking at it. The requirement is therefore not "make the board update faster" or "make the board update less often" - the board is already close to real time. The requirement is:

1. **Every background catch-up the board performs must be attributable.** Right now there is no way to say *why* the board re-rendered: a poll, a window focus, a tab re-activation, a resync from the server, or an overflow from a burst of agent writes all take the same code path and leave the same trace. AC1 asks for the reason and a timestamp; the only way to get it is to instrument the client first.
2. **A background catch-up must not move anything the viewer is looking at.** A card may move because *that task* changed (its status or priority changed) - that is information. A card may not move because *some other task in the fleet* changed and the board replaced its whole list.
3. **The trigger, if the trigger is wrong, gets fixed.** If the captured evidence shows the server asking for a resync in a situation that does not warrant one, the trigger is fixed server- or client-side rather than papered over with client-side cosmetics.

This design is deliberately two-layered: an **observability layer** that makes AC1 answerable, and a **non-disruptive catch-up layer** that makes AC2 true regardless of which trigger fired. The second layer is the durable fix; the first layer is what tells us whether a third layer (a trigger fix) is also required.

## Delivery coordinates

- Task ID: `19690ed8-f234-4db2-afae-75390ecf4396`
- Title: 💻 🐛 Tasks board visibly refreshes/jumps randomly while actively viewing it
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-19690ed8-tasks-board-jerky-refresh`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-19690ed8-tasks-board-jerky-refresh`
- Services / apps: `apps/tasks` (the board - consumer), `services/tasks-api` (change stream, cursor and resync decision - producer)
- Related task: `a3eaf271-ce86-4362-8a99-6252c4e35ebd` (the SSE change stream this board consumes)
- Product spec: n/a (Tom's report; no brain spec)
- OpenClaw workspace repository: `Stoffer-Industries/workspace` - no change planned. The diagnostics surface belongs in the app itself (Tom's browser), not in an OpenClaw skill. If the reproduction turn out to need a bookmark or a runbook for Tom, that is a separate, follow-up task - it is explicitly not a prerequisite of this design.

## What was verified before writing this design

These are the facts the design rests on. Each was read in the code, not inferred from the task description.

**The client throws the resync reason away.** `apps/tasks/src/hooks/useTaskChangeStream.js:74-77` handles a `resync` frame by calling `onResync?.()` with no arguments. The server sends `{ reason, cursor }` in that frame (`services/tasks-api/src/routes/taskStream.ts:138-149`) and the client never reads either field. The one piece of evidence AC1 asks for ("capture which SSE frame/reason triggers it") is therefore **produced by the server and discarded by the client**. There is no other channel for it: the hook exposes only `status` (`live` / `connecting` / `fallback` / `idle`), never a reason.

**Every list reload is unlabelled.** `apps/tasks/src/useTasks.js:71-100` - `reloadTasks` is called from six different places with no cause attached:

| call site | trigger | visible to the viewer? |
|---|---|---|
| `useTasks.js:212` (mount effect) | first load | yes (loading state) |
| `useTasks.js:107` (`runMutation`) | a user action | yes (loading state) |
| `useTasks.js:193-195` (`handleTaskChange`, `> MAX_TARGETED_REFRESH` = 50 ids) | a burst of >50 changed tasks in one frame | **yes, silently** |
| `useTasks.js:200-202` (`handleResync`) | the server asked for a full reload | **yes, silently** |
| `useTasks.js:229` (`refreshVisibleTasks` on the 30s poll) | the poll interval | **yes, silently** |
| `useTasks.js:235-236` (`focus` / `visibilitychange`) | the window or tab was re-activated | **yes, silently** |

A background reload never shows a spinner (`background: true` skips `setIsLoading`), so from the viewer's seat it is indistinguishable from nothing happening - until the board visibly moves.

**A background reload replaces the entire list and the board re-sorts.** `useTasks.js:83-84`: when the conditional read answers `200` (the ETag changed because *something* in the fleet changed), the whole array is replaced: `setTasks(result.tasks.map(mergeRow))`. The board then re-sorts in `apps/tasks/src/App.jsx:215-232` by priority, then "ready first", then creation date. A card's position therefore depends on fields that other agents change constantly (`status`, `priority`), and the re-sort runs on every catch-up - including catch-ups triggered by a completely unrelated task. `apps/tasks/src/App.jsx:755` and `:845` key cards by `task.id`, so the cards themselves are stable; what moves is their **order**, and that is what reads as "the board refreshed".

**The conditional read is expected to answer `200` constantly.** The list ETag changes whenever any task in the fleet changes. In a fleet where six agents write task comments and status changes continuously, the 30s poll returns a fresh payload most of the time. So "a background reload happened" is not an event - it is the normal state.

**The server has exactly four resync reasons, and each is a legitimate, known situation.**

| reason | emitted at | meaning |
|---|---|---|
| `cursor_expired` | `taskStream.ts:153` | the client's cursor fell outside the 30-minute retention window (`TASKS_API_SSE_RETENTION_MS`, `services/tasks-api/src/config/env.ts:150`) - typically a tab that was hidden or asleep |
| `replay_truncated` | `taskStream.ts:163`, `:196` | rows committed during the catch-up replay, or rows pruned mid-replay |
| `pending_overflow` | `sseConnection.ts:94` | more than 500 distinct task ids changed inside one 500ms flush window (`TASKS_API_SSE_MAX_PENDING_IDS` / `TASKS_API_SSE_MIN_INTERVAL_MS`) |
| `lag_timeout` | `sseConnection.ts:182-183` | the socket stopped draining for 10s (`TASKS_API_SSE_LAG_GRACE_MS`) |

None of these is obviously a bug. That is precisely why AC1 has to come first: **the design must not guess which one Tom is hitting.** Guessing would produce a cosmetic fix that may not fix the report, and the whole point of this task is that a plausible-sounding explanation was already written down in the task description ("Likely mechanism (lead, not confirmed)") without being confirmed.

## Service boundary and data ownership

**The Tasks API owns the change stream, the cursor and the resync decision.** `services/tasks-api` already owns the task aggregate, the durable change cursor and the `/tasks/stream` contract. It already emits a `reason` on every resync, so the contract for "why did you ask me to reload" is **already owned and already shipped** - the client is the only thing missing.

**The board owns presentation.** `apps/tasks` owns what the viewer sees: which cards are on screen, in what order, and whether a catch-up is allowed to disturb that. The board's order is *UI-local derived state* - it is computed from API-owned task fields (`priority`, `status`, `createdAt`) but the ordering itself is not a domain fact and must never be persisted server-side.

**Ownership boundary check (per `SOUL.md` / tech-design skill):**

- Natural source of truth for this fix: **two owners, each for its own half.** The *reason* a resync happened is API-owned (already exists on the wire). The *disruption* of a catch-up is UI-owned (the board's reconciliation). Neither half duplicates the other's data, and no new server state is introduced.
- No interim shim is proposed. A "debounce the reload" or "suppress the first N reloads" patch would be exactly the kind of interim step that hides the real trigger and leaves a second source of truth (a client-side suppression counter) next to the server's resync decision. The durable fix - a labelled cause on every reload plus an order-preserving reconciliation - is about as easy to build as the shim, so it is built directly.
- No database, API or wire-format change is required. The `resync` frame already carries `reason` and `cursor`; the client starts reading fields that already exist.

## Design

### Layer 1 - every catch-up carries a cause, and the causes are observable (AC1)

**1a. `reloadTasks` takes a `cause`.** `apps/tasks/src/useTasks.js` - `reloadTasks({ suppressErrors, background, cause })`. Every one of the six call sites passes a literal cause:

`initial` | `mutation` | `poll` | `window-focus` | `tab-visible` | `stream-resync` | `stream-overflow`

No cause is ever inferred at runtime, and none is defaulted - a call site that forgets a cause is a lint/test failure, not a silent `"unknown"`.

**1b. The client keeps the resync reason.** `apps/tasks/src/hooks/useTaskChangeStream.js` - `onResync` is called as `onResync({ reason, cursor })`, using the `data` the server already sent. The hook also records connect / disconnect / reconnect events with the cursor it held at the time.

**1c. A bounded diagnostics ring buffer, surfaced in the app.** `apps/tasks/src/utils/boardDiagnostics.js` (new, small, no dependencies) keeps the last 50 events: `{ at, cause, detail, changedCount, reason, cursor, status }`. It is written on every reload and every stream state change, and it is readable two ways:

- `window.__taskBoardDiagnostics` - for devtools and for the e2e test;
- a dev-only diagnostics panel in the board (behind `import.meta.env.DEV` or `?diag=1`) with a **Copy diagnostics** button, so Tom can paste a timestamped log into the task comment instead of transcribing devtools by hand.

The buffer is capped, so it cannot grow without bound, and it holds task ids and reasons only - no task content, no tokens.

**1d. The server logs its side of the same event.** `services/tasks-api/src/routes/taskStream.ts` - each `sendResync` logs the reason, the cursor, the client's `Last-Event-ID` and the connection id at info level. `services/tasks-api/src/lib/sseConnection.ts` - the `pending_overflow` and `lag_timeout` paths log the same way. This is what makes "the client asked at 03:14:02 and the server said `cursor_expired`" provable from both sides rather than inferred from one.

**AC1 is then answerable without a devtools dance:** Tom opens the board, it jumps, he clicks **Copy diagnostics**, and pastes the log. The log contains the cause (`poll` / `stream-resync` / `stream-overflow` / `window-focus` / `tab-visible`), the resync reason when there was one, the cursor, and the wall-clock timestamp.

### Layer 2 - a background catch-up must not move anything the viewer is looking at (AC2)

**2a. Reconcile instead of replace.** `apps/tasks/src/useTasks.js` - a background reload currently replaces the array wholesale (`useTasks.js:84`). Instead, the incoming rows are diffed against the current rows by id:

- a task that is present in both and whose **display-relevant** fields are unchanged keeps its identity, its position and its rendered output - the row object is reused, so React does not even re-render that card;
- a task whose display-relevant fields changed (`status`, `priority`, `createdAt`) is updated in place and *may* move - that is information the viewer asked for;
- a task that is new is inserted;
- a task that disappeared is removed.

"Display-relevant" is defined once, next to the board's sort, and the board's sort consumes it - so the sort and the reconciliation can never disagree about what counts as a change. This is the natural source of truth for the fix: the definition of "what the viewer can see" lives with the board's own sort keys, not in a second list somewhere else.

**2b. The board's re-sort stops reshuffling untouched cards.** `apps/tasks/src/App.jsx:215-232` - the sort is already stable for equal keys, so the only cards that move are the ones whose keys changed. With 2a, a fleet-wide write to an unrelated task no longer changes the array identity for cards the viewer is looking at, and no card that is not itself changed moves.

**2c. Scroll position is not disturbed by a background catch-up.** The board already has a scroll helper for a deliberate jump (`scrollToTaskIfNeeded`, `App.jsx:126-140`). A background catch-up must never call it, and must not reset the window scroll. This is asserted in the e2e test rather than left to review.

**2d. A user-initiated reload stays a user-initiated reload.** `initial` and `mutation` keep the current behaviour (loading state, wholesale replacement). The change is scoped to background catch-ups.

### Layer 3 - fix the trigger, but only if the evidence says so (AC2, conditionally)

Layer 2 makes the board non-disruptive *whatever* the trigger was. If the captured diagnostics (AC1) show a trigger that should not have fired, layer 3 fixes that trigger. Pre-committed candidates, each activated only if the evidence points at it:

- **`cursor_expired` on every tab re-activation** - the client holds its cursor across a hidden tab (`useTaskChangeStream.js:113-124` keeps `lastEventIdRef`), but the server's retention window is 30 minutes. If the evidence shows the cursor expiring far sooner than 30 minutes (e.g. the cursor is not actually being sent on reconnect, or the retention sweep prunes more aggressively than configured), the trigger is fixed - not the cosmetics.
- **`lag_timeout` in bursts** - the socket stops draining for 10s. If the evidence shows this happening while the tab is visible and healthy, the client-side reader (or the proxy's read timeout) is the suspect.
- **`pending_overflow` during agent sweeps** - more than 500 changed ids in one flush window. If this is the cause, the fix belongs in the stream's coalescing budget (`TASKS_API_SSE_MAX_PENDING_IDS`), not in the board.

**Layer 3 is not implemented speculatively.** Implementing a trigger fix without the evidence would be the same mistake as the task description's unconfirmed "likely mechanism".

## Implementation plan (file/module scope)

| file | change |
|---|---|
| `apps/tasks/src/utils/boardDiagnostics.js` | **new.** Bounded ring buffer, `record(event)`, `snapshot()`, `window.__taskBoardDiagnostics` binding, `formatForPaste()`. |
| `apps/tasks/src/useTasks.js` | `reloadTasks` gains a required `cause`; background reloads reconcile instead of replacing; every reload and stream-state change is recorded with its cause. |
| `apps/tasks/src/hooks/useTaskChangeStream.js` | `onResync({ reason, cursor })` instead of `onResync()`; record connect/disconnect/reconnect with the held cursor; record the frame kind. |
| `apps/tasks/src/App.jsx` | dev-only diagnostics panel + **Copy diagnostics** button; the board's sort consumes the shared "display-relevant fields" definition. |
| `apps/tasks/src/utils/boardSort.js` | **new.** The single definition of the board's display-relevant fields, imported by both the sort and the reconciliation (one source of truth). |
| `services/tasks-api/src/routes/taskStream.ts` | log every `sendResync` with reason, cursor, `Last-Event-ID`, connection id. |
| `services/tasks-api/src/lib/sseConnection.ts` | log the `pending_overflow` and `lag_timeout` resyncs with the same shape. |
| `apps/tasks/SPEC.md` | document the board's refresh contract: a background catch-up never reorders or re-renders cards the viewer is looking at; a card moves only when its own status/priority changes; the diagnostics surface. |
| `docs/systems/tasks.md` | add the resync-reason table (server-owned contract) and the diagnostics surface to the change-stream section. |

No change to: the wire format, the database, the task model, the OpenClaw workspace repository, or any other agent's app.

## Data model and API contract changes

**None.** The existing `resync` frame already carries `{ reason, cursor }` and an SSE `id`; `apps/tasks` starts reading those fields. The conditional-read contract (`304 Not Modified` for an unchanged list) is unchanged. The reconciliation is internal to `apps/tasks`.

## Test plan

| AC | verification | layer | how it passes |
|---|---|---|---|
| **AC1** - reproduce the unprompted refresh and capture which frame/reason triggers it, with a timestamp | the diagnostics buffer records a cause on every reload and a reason on every resync | unit (`useTasks.test.js`, `useTaskChangeStream.test.js`) | assert `reloadTasks` is called with each of the six causes; assert a `resync` frame with `{ reason: 'cursor_expired' }` reaches the diagnostics buffer with that reason and a timestamp |
| | the buffer is bounded and copy-pasteable | unit (`boardDiagnostics.test.js`) | 200 events in, 50 out, oldest dropped; `formatForPaste()` contains the reason and the ISO timestamp |
| | the server says the same thing | server (`services/tasks-api/test/taskStream.test.ts`) | assert a `resync` is emitted with the reason for `cursor_expired` and for `replay_truncated` (existing behaviour) and that the log line carries reason + cursor |
| | Tom can produce the evidence himself | manual | board + **Copy diagnostics** -> paste into the task comment; the paste contains a timestamp and a cause, so AC1 is satisfied without devtools |
| **AC2** - root-cause the client-visible disruption | a background catch-up does not move untouched cards | unit (`useTasks.test.js`) | feed a reload whose payload changes one unrelated task; assert the array identity of the other rows is preserved and the visible order is unchanged |
| | a changed task still moves | unit | a payload that changes one task's `status` updates that row and only that row's position |
| | the board does not jump or reset scroll | e2e (`apps/tasks/test/e2e/board-background-catch-up.spec.js`, Playwright) | with the board open, trigger a background catch-up (a resync frame or a poll); assert the visible card order and the window scroll position are unchanged, and that a card whose own status changed does move |
| | the trigger itself, if it is wrong | server + manual | only if AC1's evidence names a trigger: the named trigger's test asserts the resync no longer fires in that situation |
| **AC3** - the board no longer visibly jumps while it is being viewed | Tom's confirmation | manual | Tom watches the board under the same conditions that reproduced AC1 and reports no jump |
| | a recorded repro session | manual | the recorded session is attached to the task comment, with the diagnostics log alongside it |

**E2E feasibility.** `apps/tasks/test/e2e/` already has 15 Playwright specs (including `card-projection-cold-load.spec.js` and `summary-conditional-read.spec.js`, which already drive the board's refresh behaviour), and `useTasks` is unit-testable with vitest (`apps/tasks/src/useTasks.test.js` exists, 344 lines). The client-side half of AC1/AC2 is therefore covered by automated tests, and only the "Tom watches it" half of AC3 needs a human.

**What is deliberately not tested here:** the server-side resync *rates* under production load (that is a metrics question answered by the layer-1d logs, not a test).

## Post-acceptance correction: mobile task-detail render budget

Tom's acceptance run showed that the board-position repair did not cover the
whole symptom: opening `e1fb80f5` could terminate Mobile Safari's WebContent
process. That task's live detail is 294,414 bytes and carries a 9,358-character
description plus 228 comments (223,668 characters of comment text). The editor
was parsing, sanitizing and mounting every Markdown comment synchronously.

The source of truth remains the API-owned task detail; the repair is UI-local
render state. The editor renders the newest 20 comments and reveals older pages
of 20 on demand. The total count remains visible, so bounded rendering does not
hide that history exists. A task-id change resets the window before rendering.

Measured with the exact live `e1fb80f5` payload in a 390x844 WebKit viewport:

| shape | editor ready | comment cards | DOM elements | body scroll height | HTML chars |
| --- | ---: | ---: | ---: | ---: | ---: |
| eager history (merged PR #1334) | 509 ms | 228 | 5,340 | 209,139 px | 486,666 |
| bounded initial page | 226 ms | 20 | 639 | 18,763 px | 150,876 |

An iPhone 16e simulator running iOS 26.3 also loaded the exact task through
Mobile Safari after the repair and kept its WebContent process alive. That
proves the device/WebKit path, not Tom's physical phone's memory ceiling; Tom's
acceptance remains the final physical-device check.

## Rollout and rollback

- **Slice 1 (this PR's scope):** layer 1 + layer 2 + the docs. Shipped behind no flag - the change is a no-op for behaviour until a catch-up happens, and after it the behaviour is strictly less disruptive.
- **Slice 2 (conditional, separate PR):** layer 3, only if the AC1 evidence names a trigger. It ships on its own so the trigger fix can be reviewed (and reverted) without the cosmetics.
- **Rollback:** the reconciliation is a pure client-side function; reverting the PR restores today's behaviour exactly. The server-side change is additive logging only - it cannot change stream behaviour, so it is safe to leave in place if the client half is reverted.

## Open questions and risks

1. **Is production actually on the stream path?** If the deployed `tasks-api` predates the SSE work, the board is on the 30s poll path and the resync reasons never fire - the diagnostics will show `poll` as the cause and layer 3 is irrelevant. **This is the first thing to check** (one `curl` against `/tasks/stream` in the deployed environment), because it changes which layer matters.
2. **Is the "jump" a reordering or a content flash?** The design assumes reordering (order is derived from fields other agents change). If Tom's board actually blanks or shows a spinner, the cause is elsewhere (the `background` flag not being honoured on some path). The diagnostics buffer distinguishes the two: it records the cause and the row count before/after, so a flash shows up as a reload with a different cause than expected.
3. **Risk of masking a real problem.** A board that no longer moves could hide a genuine data-change signal. Mitigation: the diagnostics buffer records every reload *and* every row change, so the movement is still observable - it is just no longer disruptive. This is why layer 1 ships in the same PR as layer 2 rather than after it.
4. **Risk of a stale-looking board.** If reconciliation keeps a card where it is even though the server's order changed for a reason we did not model, the board could drift from the server's order. Mitigation: reconciliation is by id, and a task whose display-relevant fields changed is always re-placed; the board's sort remains the single authority on order within a column.
5. **AC3 needs Tom.** The design can make the board non-disruptive and prove it in tests; it cannot make the human confirm. If Tom is unavailable, AC3 stays open and the task stays in `acceptance` - it does not get closed on the strength of the automated tests alone.
6. **Scope boundary:** if the evidence says the jump is caused by a *server* push (e.g. the board is served behind a proxy that injects a reload), this design does not cover that - it would be a separate investigation with its own task.
