# Pulse — App Specification

## Overview

Pulse is the Sindustries desktop shell. It hosts multiple operational apps
behind a single URL and a vertical collapsible sidebar on the left, so
users stay oriented and the team can add new tools without fragmenting the
surface.

- **Audience:** internal Sindustries operators (Tom and the agent team).
- **Route:** `apps/mission-control` is deployed at the `/` surface.
- **Tabs in MVP:** Tasks, Bookmarks, Flow metrics, Design System, Content, SIndustries.
- **Non-goal:** mobile/responsive (desktop ≥ 1280px only).

## Flows

0. **Authenticate before the shell mounts.** Mission Control boots under the
   existing Sindustries Clerk identity pool. While Clerk or the Tasks API
   allowlist check is loading, no tab content mounts and no domain request is
   made. A signed-out visitor is redirected to sign-in with no sign-up route or
   CTA. A valid Clerk identity whose immutable user ID is not in the Tasks API
   product allowlist sees “Not authorized” and no shell content. Tom's existing
   Clerk identity is the initial authorized account. Signing in once here also
   reuses the existing primary session through satellite auto-sync; the Tasks iframe must
   not prompt again. Verification: `src/auth/AuthBoundary.test.jsx`; the real
   cross-domain primary/two-satellite handshake is verified against deployed
   staging because local origins cannot prove Clerk domain topology.
1. **Switch tabs.** User clicks a row in the vertical sidebar.
   - Updates the URL path (e.g. `/tasks` → `/bookmarks`).
   - Renders the new tab content without a full page reload.
   - The previously active tab's state is preserved when the user returns.
   - The active row carries `aria-current="page"`.
2. **Collapse / expand the sidebar.** User clicks the toggle at the top of
   the sidebar.
   - Toggles between an expanded layout (icon + label, 200px wide) and a
     collapsed layout (icon only, 48px wide) with a 160ms ease transition.
   - Persists the choice to `localStorage` (`pulse.sidebar.collapsed`).
   - The toggle exposes `aria-pressed` and `aria-label` ("Collapse
     sidebar" / "Expand sidebar") so screen readers announce the action.
2a. **Toggle the day/night theme.** User clicks the theme toggle at the
    bottom of the sidebar (above the collapse toggle, separated by a
    thin divider).
   - Flips `data-si-theme` on the shell's `<html>` between `dark` and
     `light`. The chosen value is the source of truth and persists to
     `localStorage` under the `pulse-theme` key (the canonical storage
     key, shared with iframe-based tabs).
   - Broadcasts a `pulse:theme` postMessage to every `<iframe>` in the
     document so iframe-based tabs (currently the Tasks tab) follow
     along live without a reload.
   - The toggle's `aria-label` reflects the *next* theme ("Switch to
     light theme" when current is `dark`, "Switch to dark theme" when
     current is `light`) so screen readers announce the action.
   - When the sidebar is collapsed, the toggle is icon-only but the
     `aria-label` is preserved.
   - The shell re-renders the toggle's label when another browser tab
     updates the same key (storage event) so multi-tab users see the
     latest value.
3. **View flow metrics.** User is on the Flow metrics tab.
   - Fetches tasks from the Tasks API on mount.
   - Shows three cards: median cycle time, p90 cycle time, tasks counted.
   - Shows a weekly throughput bar chart for the last 8 weeks.
   - Shows a WIP-by-status bar chart for `open`, `ready`, `doing`, `acceptance`.
   - Filter row narrows the dataset by assignee and/or tag.
4. **Use the Tasks app from inside Pulse.** User clicks the Tasks tab.
   - Embeds the existing Tasks app via iframe at the same path the
     standalone Tasks app serves, preserving its functionality.
   - The frame uses `sandbox="allow-scripts allow-same-origin allow-forms"`,
     `allow="clipboard-write"`, and a strict-origin referrer policy. Tasks
     separately restricts embedders to the exact production and staging
     Mission Control origins with CSP `frame-ancestors`.
5. **View the bookmark pipeline.** User is on the Bookmarks tab.
   - On mount, fetches `bookmark-review-state.json` and
     `bookmark-transitions.jsonl` from the dev-only `/api/*` endpoints
     served by the Vite plugin in `vite.config.js`.
   - Renders a header, a toolbar (time window + topic select + refresh),
     a pending-approvals banner when `approvalLocks` has entries, a
     single-row KPI grid of `reviewStatus` counts (pending approvals sit
     above the row in their own Card), a three-column curation breakdown
     (Implement-bound / Monitoring / Uncurated), a Sankey diagram of the
     curation pipeline (collapsed by default; Expand to render), a
     pipeline funnel and per-topic count, a line chart of state counts
     over time (with hover crosshair + tooltip), and the most recent 20
     transitions in scope.
   - Auto-refresh on `window.focus`; manual refresh via the toolbar
     button. Filter state does NOT persist across reloads.
6. **View the Design System.** User is on the Design System tab.
   - Renders the shared `DesignSystemPage` specimen from
     `@sindustries/ui/specimen` (the same component that previously lived
     inside the Tasks app).
   - The specimen owns its own design-kit navigation, theme toggle, and
     kit-page state (Tokens / Pulse / Brand).
   - Renders correctly in both light and dark mode via the
     `@sindustries/design-tokens/styles.css` palette that the shell
     already loads — no new opaque colours.
7. **Manage the Content Scheduler 10-day calendar.** User is on the Content tab.
   - **Principal probe first.** On mount the tab calls
     `GET /api/v1/auth/principal` with the Clerk session bearer BEFORE it
     fetches any scheduler data. A `200` permits the data load; a `403`
     renders a tab-local **Not authorized** state ("You are signed in, but
     this account is not authorized for the Content Scheduler") and mounts
     neither the calendar nor the composer; a `401` — or a token that could
     not be obtained at all — renders a fail-closed authentication error
     with an explicit **Retry**. Any scheduler data already on screen is
     cleared when the credential stops being accepted, and the background
     poll stops while the tab is in a refused state.
   - **Signed-out flow.** A visitor with no Clerk session reaches the
     Content tab without a usable session: the shell's own sign-in gate
     applies before the tab mounts, and the tab never fetches scheduler
     data. If a session cannot be obtained inside the tab, the client
     makes **no request at all** — there is no unauthenticated read to fall
     back to, and the tab renders a fail-closed authentication error with
     an explicit **Retry**. The API's own answer to an anonymous request is
     `401 AUTH_REQUIRED` JSON, not an HTML redirect: the redirect is the
     shell's job, not the API's.
   - **Forbidden flow.** The visitor is signed in, but their Clerk subject
     is not on the scheduler allowlist. The principal probe answers `403
     AUTH_FORBIDDEN`, the tab renders **Not authorized** ("You are signed
     in, but this account is not authorized for the Content Scheduler"),
     mounts neither the calendar nor the composer, and no item data is
     fetched. There is no invitation to create an account — an
     authenticated-but-unauthorised identity is a server-side allowlist
     decision, never a self-serve signup.
   - **Authorised flow.** The visitor is signed in and their subject is
     allowlisted. The probe answers `200`, the tab fetches the queue and
     today's publish status in parallel, and every later request carries a
     fresh bearer obtained through the `getAccessToken()` seam. No second
     sign-in prompt appears, and no cookie is sent.
   - **Cross-origin note.** The Content tab is a native React tab, not an
     iframe, and the API lives on a different origin from the shell. The
     credential is therefore an `Authorization` header, not a cookie. See
     [`docs/systems/mission-control.md`](../../docs/systems/mission-control.md) for
     the full native-tab topology.
   - On mount, fetches the queue from the Content Scheduler API
     (`/api/v1/content-scheduler/items`) and today's publish status
     (`/api/v1/content-scheduler/today-status`).
   - Renders the **day-status banner** ("✓ 0/3 posts published today" etc.)
     at the bottom so the operator can see at-a-glance whether the daily
     X-post cap is reached.
   - **Composer (top).** The composer has a `Single tweet` / `Thread`
     kind selector (task 1016cbff PR B). Single mode is the existing
     form: a tweet body (≤1000 chars), a source (`ops_notes` /
     `cto_craft` / `manual` / `other`), and an optional `scheduledFor`
     timestamp; submit posts to the Content Scheduler API and reloads
     the calendar. Thread mode renders ordered textareas (one per part),
     each with a live `n/280` count, and per-part Add / Remove /
     Move-up / Move-down controls. Thread submit requires 2–7 non-empty
     parts and posts one `kind=thread` create with the full part list
     (the root tweet is `parts[0]`); the server stores positions
     1..n as `ContentSchedulerThreadPart` rows.
   - **Thread cards (one aggregate per scheduledFor).** When the queue
     includes a `kind=thread` item, the card renders as a single
     calendar row with a `Thread · N parts` badge and the root text
     preview. An `Expand` toggle reveals the numbered reply parts in
     order. Editing a thread replaces the full part list via one
     aggregate `PATCH /items/:id`; the server clears approval if the
     item was approved (the UI surfaces this with an inline note), and
     Tom must re-approve after saving. Approve / Unapprove / Publish /
     Remove / drag-to-reschedule all operate on the aggregate id, never
     on individual parts.
   - **Open edit draft ownership.** The 30s background refresh (below)
     replaces the queue with fresh server copies. While an item's edit form
     is open, the operator's unsaved draft is the source of truth: the
     refresh must NOT overwrite the body, the schedule, or the thread parts
     with the server copy, even when the server copy is unchanged. The draft
     is adopted from the server only when no edit session is open — on the
     initial render, when the operator clicks **Edit**, and again after
     **Cancel** or a completed **Save**. Rows that are not being edited
     still refresh normally, so auto-posted items keep appearing while
     another row is mid-edit.
   - **Background poll cadence.** The tab refreshes the queue and
     today-status every **30 seconds** while it is mounted (task
     `f597a4a3`, AC4 — the cadence was 10s). The interval does no work
     while the tab is hidden, and a `window.focus` or a visibility
     restoration refreshes immediately, so returning to the tab never
     waits for the next tick. The interval is UI-only: it never drives
     publishing.
   - **Calendar grid.** The primary view is a 10-day forward calendar
     from today through today + 9 in `Pacific/Auckland`. Each day is a
     column labelled "Wed 16 Jul" style (weekday short + day + month
     short). Approved, queued, published, and scheduled imported draft items
     render as cards in the day column matching their `scheduledFor` date.
   - **Unscheduled overflow.** Items with no `scheduledFor` or a date
     outside the 10-day window appear in an "Unscheduled" overflow panel
     after the calendar grid.
   - **Drag-and-drop reschedule.** Tom drags a non-published card onto
     a different day column. The client computes the new ISO via
     `Intl.DateTimeFormat` (handles NZST/NZDT and the DST start edge),
     preserving the existing HH:MM or defaulting to 09:00, and PATCHes
     `/api/v1/content-scheduler/items/:id`. **No reorder API call is
     made when the drop is refused at the UI layer** — see the max-three
     guard below.
   - **Published cards.** `draggable={false}`, greyed style, with a
     "Published" badge and the X post URL link when present. The day
     column header shows a `✓ Published` indicator when a card on that
     day has already published.
   - **Approve gate.** Imported drafts show a Draft badge while unscheduled.
     Scheduling a draft promotes it to the queue and exposes the Approve
     action; items are not publishable until `approvedAt` is set. The Publish
     button is disabled with a tooltip when the item is unapproved. Manual
     publish is still available in the composer flow for on-demand posting;
     event-driven auto-publish on `scheduledFor` arrival is documented in the
     [auto-post system spec](../../docs/systems/content-scheduler.md#auto-post-event-driven-delayed-jobs).
   - **Browser publish command.** The Publish button calls
     `POST /api/v1/content-scheduler/items/:id/manual-publish` with the Clerk
     session bearer. It does not call the worker-owned
     `POST /items/:id/publish` (that route requires the machine
     `x-actor-secret`, which the browser never holds), and it sends no
     `x-actor` header — the server attributes the publish to the verified
     principal.
   - **Max-three-published-per-day guard.** When Tom drags a card onto a
     day column that already has three published items, the drop is refused
     at the UI layer with the inline error `"Daily cap reached
     post — choose another day."`. No API call is made. The same rule is
     enforced server-side by `guardPublish` (`code:
     already_published_today`, `409 Conflict`) for manual and auto-post
     publish attempts. The day boundary is computed in
     `Pacific/Auckland` on both sides. A published thread counts as one
     day unit against the cap regardless of how many X posts it created.


## Screens

| Screen | Route | Component | Key interaction |
|---|---|---|---|
| Sidebar | `(shell-level)` | `Sidebar.jsx` | Vertical collapsible nav with collapse toggle + day/night theme toggle (Design System `Button` `variant="nav"` and `variant="ghost"`); state persisted via `localStorage` |
| Tasks | `/tasks` | `Tabs/TasksTab.jsx` (iframe) | Embedded tasks app — all existing flows remain available |
| Bookmarks | `/bookmarks` | `Tabs/BookmarksTab.jsx` | Bookmark pipeline dashboard (Compounding % (7d) KPI tile, state-count KPIs, curations, Sankey of the curation pipeline, funnel, per-topic counts, state counts over time, recent transitions); toolbar filters by time window + topic |
| Flow metrics | `/flow-metrics` | `Tabs/FlowMetricsTab.jsx` | Filter row (assignee, tag), metric cards, throughput chart, WIP chart |
| Design System | `/design-system` | `Tabs/DesignSystemTab.jsx` | Shared `DesignSystemPage` specimen (Tokens / Pulse / Brand); follows the shell's `data-si-theme` (the Mission Control tab bar is the canonical navigation — no in-page back link, no in-page theme toggle) |
| Content | `/content-scheduler` | `Tabs/ContentSchedulerTab.jsx` | Content scheduler 10-day calendar: composer + 10-column day grid (Pacific/Auckland) + Unscheduled overflow + drag-and-drop reschedule; max-three-published-per-day drop guard at the UI layer |
| SIndustries | `/sindustries` | `Tabs/SIndustriesTab.jsx` | Embedded `sindustries.co.nz` via iframe; falls back to an external-link card if the upstream `X-Frame-Options`/`CSP` blocks embedding (timeout-based detection, ~8s) |
| 404 / unknown path | `/<anything>` | falls back to Tasks tab | The default tab renders; no error surface |

## E2e Coverage

The Playwright e2e suite for Pulse is **deferred** until the shell lands
in production and the team settles on viewport styling. Until then, the
unit tests in `src/App.test.jsx`, `src/Sidebar.test.jsx`,
`src/flowMetrics.test.jsx`, `src/bookmarkPipeline.test.js`,
`src/bookmarkStateSource.test.js`, `src/tabs/BookmarksTab.test.jsx`,
and `src/tabs/DesignSystemTab.test.jsx`
cover the tab registry, URL routing, sidebar collapse/expand,
localStorage persistence, the flow-metrics calculations, the
bookmark pipeline dashboard behaviour, and the Design System
specimen mount.

| Flow | Plan |
|---|---|
| Switch tabs | Vitest: `App.test.jsx` covers sidebar click → URL update |
| Sidebar collapse/expand | Vitest: `Sidebar.test.jsx` covers toggle, persistence, active-row marker, and aria-label contract |
| Day/Night theme toggle | Vitest: `Sidebar.test.jsx` covers shell toggle click → `data-si-theme` flip + `pulse-theme` write + iframe `postMessage` broadcast, aria-label reflects next theme, storage-event cross-tab sync, collapsed-state icon-only behaviour |
| Cycle-time math | Vitest: `flowMetrics.test.js` covers median, p90, windowing |
| Weekly throughput bucketing | Vitest: `flowMetrics.test.js` covers Monday-aligned buckets |
| WIP by status | Vitest: `flowMetrics.test.js` covers status grouping |
| Bookmark pipeline counts (KPIs, funnel, topics) | Vitest: `bookmarkPipeline.test.js` covers `kpiCounts`, `funnelRows`, `topicCounts` |
| Curation bucketing | Vitest: `bookmarkPipeline.test.js` covers `curationGroups` threshold + sort |
| Design System specimen mount | Vitest: `tabs/DesignSystemTab.test.jsx` covers kit nav, default active kit tab, no in-page back link, no in-page theme toggle, mirror of `data-si-theme` on first render and on shell theme flip |
| Recent transitions | Vitest: `bookmarkPipeline.test.js` covers `recentTransitions` scope + ordering |
| State source fetch | Vitest: `bookmarkStateSource.test.js` covers parallel fetch + 404 → empty defaults |
| BookmarksTab render | Vitest: `tabs/BookmarksTab.test.jsx` covers loading/data/error/refresh paths |
| Compounding % (7d) KPI tile | Vitest: `compoundingSignal.test.js` covers schema validation, classify, stale, bands (24.9/25.0/49.9/50.0 boundaries), subtitle, headline formatting; `tabs/BookmarksKpiRow.test.jsx` covers the same bands at the component level plus missing/malformed placeholders, stale marker, subtitle, and independent-failure semantics |
| SIndustries tab iframe + fallback | Vitest: `tabs/SIndustriesTab.test.jsx` covers initial iframe render, fallback after timeout, and success-path load event |
| Content Scheduler 10-day calendar | Vitest: `tabs/ContentSchedulerTab.test.jsx` covers composer create/approve/publish/remove, calendar grid layout, Unscheduled overflow, drag-and-drop reschedule (HH:MM preservation + 09:00 default), max-three-per-day drop guard, published read-only badge, today-status banner; pure helpers in `tabs/contentSchedulerCalendar.test.js` cover NZST/NZDT offset + DST start edge + day-key grouping |
| Content Scheduler open-edit draft ownership | Vitest: `tabs/ContentSchedulerEditDraft.test.jsx` covers the 30s refresh against an open edit form — single and thread drafts survive an unchanged poll and a changed poll, a non-edited row still refreshes while another row is mid-edit, **Save** sends the local draft rather than the polled server copy, and **Cancel** discards the draft back to the latest server copy |
| Content Scheduler background poll cadence | Vitest: `tabs/useContentScheduler.test.jsx` covers the 30s cadence (and the absence of a poll at the old 10s point), no interval work while the tab is hidden, an immediate refresh when the tab becomes visible again, and an immediate refresh on `window.focus` |
| Content Scheduler authorization states | Vitest: `tabs/useContentScheduler.test.jsx` covers the principal probe running BEFORE the data load, the not-authorized state on a 403 (no data loaded), stale data cleared when a later poll is refused, and the fail-closed error state when the token cannot be obtained; `contentSchedulerApi.test.js` covers the browser manual-publish route, the principal probe request, the preserved 401/403 error envelopes, and the no-fetch-on-token-failure rule |
| Content Scheduler signed-out / forbidden / authorised flows | Vitest: `tabs/useContentScheduler.test.jsx` and `tabs/ContentSchedulerTab.test.jsx` cover the three flows end to end in the shell — signed-out (no request is made and no calendar mounts), forbidden (`403` → **Not authorized**, no data loaded), and authorised (`200` → the queue and today-status load and the tab renders). API side: `services/content-scheduler-api/test/clerkGate.test.ts` and `test/authPrincipal.test.ts` cover the matching `401`/`403`/`200` answers before Prisma. |
| Content Scheduler deployed staging smoke | **Not yet covered.** AC4 requires evidence against a **deployed staging** API and Mission Control — one browser-minted session token answering `200`, one valid-but-not-allow-listed token answering `403`, one sign-in, and no second prompt. Localhost-only evidence cannot satisfy it; the Playwright suite for Pulse is deferred, so this evidence is recorded manually in Chromium and WebKit. Design: `docs/specs/content-scheduler-clerk-auth-tech-design.md` |

## Data Sources

- **Tasks API** at `http://localhost:4001/api/v1/tasks` (port-overridable).
- **Content Scheduler API** at `http://localhost:4003/api/v1` (port-overridable). Browser requests carry the shared Sindustries Clerk session as `Authorization: Bearer <session JWT>` obtained from the existing in-memory `getAccessToken()` seam; no cookie is sent (`credentials: 'include'` was removed with the Clerk cutover). A token that cannot be acquired means no request is made. The scheduler API answers `401 AUTH_REQUIRED` when no valid credential is presented and `403 AUTH_FORBIDDEN` when a verified Clerk subject is not on the scheduler allowlist — a signed-in Mission Control user can still be refused by the scheduler.
- **No new backend, no new analytics warehouse.** All metrics are computed
  client-side from the tasks API response.
- **Cross-origin theme broadcast.** The shell and the Tasks app run on
  different ports (5174 vs 5173), so they cannot share `localStorage`.
  The shell owns the canonical `pulse-theme` key and broadcasts a
  `{ type: 'pulse:theme', theme: 'dark' | 'light' }` postMessage to
  every `<iframe>` `contentWindow` on toggle. Iframes verify the
  `event.origin` against the shell's `VITE_SHELL_ORIGIN` env var
  (default `http://localhost:5174`) before applying the value.
- Optional override via `VITE_TASKS_API_BASE_URL`.
- The embedded Tasks application URL is configured via `VITE_TASKS_APP_URL`;
  local development defaults to `http://localhost:5173`, while deployed builds
  fail closed when the variable is missing. The Vercel environment matrix
  supplies the environment-appropriate staging or production Tasks hostname,
  so a missing variable cannot point staging at production or the iframe at
  localhost.
- The Flow metrics dashboard issues a single GET against the Tasks API with
  `?includeArchived=true&sort=priority&limit=10000` so the dashboard covers
  the full archive (including done/closed tasks) without per-page pagination.
  This is the only Tasks API request the dashboard makes — see
  `apps/mission-control/src/tasksApi.js` (`getTasks`).
- **Content Scheduler** state is read from the Content Scheduler API at
  `/api/v1/content-scheduler/items` and `/api/v1/content-scheduler/today-status`.
  Its base URL is overridable via `VITE_CONTENT_SCHEDULER_API_BASE_URL`.
  The publish flow is server-side (Content Scheduler API posts to X with
  OAuth 1.0a); the Mission Control client never holds X credentials. The
  "max three X posts per day" rule is computed in `Pacific/Auckland` on both the
  client (UI drop guard) and the server (`guardPublish`). The calendar grid
  uses native HTML5 drag-and-drop; pure timezone helpers live in
  `apps/mission-control/src/tabs/contentSchedulerCalendar.js` and use
  `Intl.DateTimeFormat` to handle the NZST/NZDT offset and DST start edge.
  Auto-publish on `scheduledFor` arrival is a separate subsystem documented
  in [`docs/systems/content-scheduler.md`](../../docs/systems/content-scheduler.md)
  under [Auto-post (event-driven delayed jobs)](../../docs/systems/content-scheduler.md#auto-post-event-driven-delayed-jobs).
  See [`docs/systems/content-scheduler.md`](../../docs/systems/content-scheduler.md)
  for the full system contract.
- **Bookmark state** is read by the Bookmarks tab from
  `brain/state/bookmark-review-state.json` (via the dev-only Vite
  plugin's `/api/state` endpoint) and from
  `analytics.bookmark_transitions` in Postgres (via the dev-only Vite
  plugin's `/api/transitions` endpoint). The plugin resolves the
  workspace `brain/` directory via the `WORKSPACE_ROOT` env var,
  falling back to three levels up from the Vite config. When
  `DATABASE_URL` is unset, the connection fails, or the query rejects,
  `/api/transitions` falls back to
  `brain/state/bookmark-transitions.jsonl` so local development never
  depends on database availability. The plugin is a no-op in
  production (`vite build`) and the tab renders an empty state.
  Optional override via `VITE_BOOKMARK_STATE_BASE_URL` for staging/prod.
- **Compounding signal** is read by the Bookmarks tab from
  `brain/state/compounding-signal.json` via the dev-only Vite plugin
  route `GET /api/compounding-signal` (404 when the file is missing,
  500 when malformed). The tile renders the headline percentage with
  one of four bands — green ≥ 50%, amber 25-49%, red < 25%, neutral for
  null/missing/malformed — plus a subtitle `<referenced>/<eligible>
  referenced · <n> dossier promotions`. A stale marker appears when
  `generatedAt` is more than 8 days old (read-time condition; the
  artifact itself is never rewritten to say "stale"). A signal fetch
  failure never blocks the rest of the tab — the `compoundingSignal`
  field on `loadBookmarkState()` is independent of `snapshot` and
  `transitions`, and the tab's global error card is not triggered by a
  missing or malformed signal. The signal is produced by
  `agents/workflows/bookmarks/scripts/compute_compounding_signal.py`
  and is read-only against all upstream pipeline data. See
  [`agents/crons/prompts/bookmark-compounding-signal.md`](../../agents/crons/prompts/bookmark-compounding-signal.md)
  for the calculator contract and failure-case recovery — the operator runbook
  `docs/runbooks/bookmark-compounding-signal.md` was retired with PR #583.

## Open Items

- E2e Playwright suite (spec-driven, deferred).
- **Content Scheduler deployed staging smoke** (task `7f3ba2e1`, PR #1241):
  the cross-origin bearer smoke against a deployed staging API and Mission
  Control — one browser-minted session token answering `200`, one
  valid-but-not-allow-listed token answering `403`, one sign-in, and no
  second prompt — is still outstanding. It needs no new environment
  sources: the Clerk material already provisioned for tasks-api is what the
  scheduler reads. Until that evidence exists no acceptance criterion is
  ticked and the delivery PR stays a draft.
- Promote the inline tab icons into a Design System `Icon` primitive so
  other shells can stop inlining SVGs.
- Filter persistence across reloads (deferred per Q4 — matches the
  standalone dashboard's behaviour before `tools/bookmark-dashboard/`
  was retired on 2026-07-16).
