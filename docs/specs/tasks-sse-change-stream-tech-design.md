---
status: draft
task_id: a3eaf271-ce86-4362-8a99-6252c4e35ebd
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Add a throttled SSE change stream for Tasks

## Product intent summary

There is no linked brain product spec. This design implements the task directly:

> "Add a throttled Server-Sent Events change stream for the Tasks board so clients receive task updates without 3-second polling or repeated full-list responses. The stream must coalesce bursts of writes, enforce a per-client delivery limit, and remain safe when the API has more than one Fly instance. HTTP mutations remain the source of truth; the stream is a notification channel that causes targeted summary/detail refreshes."

The board today polls the full task list every three seconds from every visible client. That is the dominant cost in Tasks' Neon egress and it is also the reason the board feels laggy: a change is visible only when the next poll lands. This design adds a server-to-client notification channel over SSE so a committed mutation reaches an open board in well under a second, while the mutation path (HTTP `POST`/`PATCH`/`DELETE` on the Tasks API) stays the single source of truth.

The stream is a *notification* channel, not a data channel. It carries "these task ids changed, here's the change kind and a cursor" — never task bodies. The client reacts by refreshing only the affected tasks. That distinction is the whole design: it is what keeps the stream cheap and what keeps the API's write path unchanged.

## Delivery coordinates

- Task ID: a3eaf271-ce86-4362-8a99-6252c4e35ebd
- Title: 💻 Add a throttled SSE change stream for Tasks
- Repository: Stoffer-Industries/sindustries
- Branch: `task-a3eaf271-sse-change-stream`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-a3eaf271-sse-change-stream`
- Service: `services/tasks-api` (API + durable cursor), `apps/tasks` (consumer)
- Product spec: n/a
- OpenClaw workspace repository: Stoffer-Industries/workspace — no change planned; this design needs no `.openclaw` edit.

## Service boundary and data ownership

**Owner of the contract and the data: `services/tasks-api`.** The Tasks API already owns the task aggregate, its write path, and the tasks Postgres schema. The change stream is a new read-side projection of that same aggregate, so it belongs in the service that owns the data — not in the UI, not in a new service, not in the OpenClaw workspace.

- **Data ownership.** A new `TaskChangeEvent` table in the tasks-api Postgres schema (same Neon database, same schema as `Task`). It is an append-only cursor: `seq` (monotonic), `taskId`, `kind`, `actor`, `changedAt`. It is written **inside the same transaction** as the task mutation, so the cursor can never skip a committed change or invent one.
- **API contract ownership.** The SSE endpoint lives on the Tasks API, under the existing `/api/v1/tasks` mount and therefore under the existing `requireAuthenticatedUser` gate. The wire format (event names, payload shape, `Last-Event-ID` semantics) is owned by this service and documented in `docs/systems/tasks.md`.
- **Direct consumers.** `apps/tasks` (the board) is the only consumer in scope. `apps/mission-control` reads the Tasks API and may adopt the stream later; it is explicitly out of scope here, and the endpoint is designed to be consumable by it without a breaking change.
- **Why not a new service / a new queue.** A separate stream service would need the task write path to publish to it, which means either a second write path or a transactional outbox into an external broker — more machinery than the problem needs, and a new operational surface to run on the consolidated platform. The platform is one Fly app with shared fate; adding a fifth child process to it is a cost and blast-radius decision that this task does not need to make.
- **Extraction / migration plan.** None. This is additive inside an existing service boundary; there is no temporary placement to migrate away from.

## Ownership boundary check

The natural source of truth for "a task changed" is **database-backed domain data plus an API-owned contract**. It is not UI-local state (a browser cannot observe another browser's mutation), not an in-process emitter (wrong the moment a second instance exists), and not a workflow/OpenClaw boundary (the board is a human-facing surface, not an agent surface).

Two candidate mechanisms were compared for the shared notification layer:

1. **Postgres `LISTEN`/`NOTIFY`.** Lowest latency, but Neon runs the pooled connection through PgBouncer, which does not reliably deliver `LISTEN`/`NOTIFY` — it requires a dedicated direct connection per instance and a reconnect/replay story of its own. It also gives no durable cursor, so a reconnecting client has nothing to catch up from. Rejected for now; recorded as a possible latency optimisation *behind* the cursor (see "Open questions and risks").
2. **Durable change cursor + per-instance tailer.** One indexed query per instance per tick, one row per mutation, and the cursor doubles as the catch-up source for reconnecting clients and as the resync oracle when a client falls too far behind. Chosen.

Mechanism 2 is also the one that satisfies AC4's explicit requirement that "an in-process-only emitter is not accepted as the production design" — the shared artefact is a table in the database every instance already talks to, not a socket or a broker.

Per Rowan's incremental-delivery posture: the durable solution here is about as easy as the interim shim, so the durable solution is what gets built. There is no interim in-process emitter, and therefore no migration work deferred onto a later task.

**Coordination with sibling task `f597a4a3` ("Reduce Tasks/Neon egress from full-thread polling").** That task owns the *list* payload (summary vs detail split, conditional `ETag`/`If-None-Match` list responses) and the *fallback* polling cadence; it does not own a realtime channel. This design does not depend on it: the stream's targeted refresh uses the **existing single-task detail endpoint** (`GET /api/v1/tasks/:id`, already called by `refreshTask` in `apps/tasks/src/useTasks.js`), so targeted refresh is correct on its own. The two compose rather than conflict — when `f597a4a3` lands its conditional list GET, this design's fallback path becomes materially cheaper, and this design's targeted refresh becomes the primary path. The fallback poll interval in this design is therefore expressed as "the interval the conditional-GET path supports", defaulting to the current 3s until that task ships a conditional endpoint.

## Design

### 1. Durable change cursor (the shared mechanism)

New Prisma model in `services/tasks-api/prisma/schema.prisma`:

```prisma
model TaskChangeEvent {
  seq       BigInt   @id @default(autoincrement())
  taskId    String   @db.Uuid
  kind      String   // created | updated | status_changed | archived | comment | approval | attention_owner
  actor     String?
  changedAt DateTime @default(now())

  @@index([changedAt])
}
```

- `seq` is a Postgres sequence — monotonic, gap-free-enough, and cheap to compare. It is the SSE `id:` and the `Last-Event-ID` cursor. Prisma returns `BigInt`; the API converts to a decimal string at the boundary (`seq.toString()`), because `BigInt` is not JSON-serialisable and must never leak into a payload.
- **Write path.** Every committed task mutation writes exactly one cursor row in the *same* transaction as the mutation. The existing write sites are already transactional: `services/tasks-api/src/routes/tasks.ts` (create ~L552, update ~L847), `services/tasks-api/src/routes/taskApprovals.ts`, `services/tasks-api/src/routes/taskAttentionOwners.ts`, and the comment path. The implementation adds the cursor insert *inside* those existing `prisma.$transaction` blocks rather than wrapping them — one extra statement per transaction, no new transaction, no new failure mode.
- **Retention.** A bounded retention window keeps the table small: rows older than `TASKS_API_SSE_RETENTION_MS` (default 30 minutes) are pruned in bounded batches (e.g. 500 rows) by a per-instance pruner that runs at most once a minute. Pruning is idempotent, so multiple instances pruning concurrently is safe.
- **Cost.** One index-scan-friendly `INSERT` per mutation and one `DELETE` batch per minute per instance. Compared with the status quo (every visible board downloading the full list every 3 seconds), this is a rounding error against Neon egress.

### 2. Per-instance tailer

Each API instance runs one tailer (one per instance, not one per client):

- Ticks every `TASKS_API_SSE_TICK_MS` (default 250ms).
- Each tick: `SELECT seq, taskId, kind, changedAt FROM TaskChangeEvent WHERE seq > $lastSeen ORDER BY seq ASC LIMIT $batch` (default batch 500).
- On boot the tailer starts from the current `MAX(seq)` — a fresh instance does not replay history into clients that were never connected to it.
- The tailer fans the rows out to the instance's local SSE connections, each of which applies its own coalescing/throttling.

The tailer is the only place that reads the cursor for streaming. It is a `setInterval` in the API process with an explicit `unref()` so it never holds the process open during shutdown, and it is stopped by the existing shutdown path.

### 3. The SSE endpoint

`GET /api/v1/tasks/stream` — mounted under the existing `/api/v1/tasks` router, therefore already behind `requireAuthenticatedUser` (see `services/tasks-api/src/app.ts`). No new auth path, no new credential.

**Auth transport.** The browser sends `Authorization: Bearer <Clerk token>` on every API call today (`apps/tasks/src/tasksApi.ts` L157-158 via `getAccessToken()` in `apps/tasks/src/auth/token.js`). The browser `EventSource` API **cannot** set an `Authorization` header, and putting the Clerk token in the query string would leak a live session token into access logs and browser history. So the client uses **`fetch()` + `ReadableStream`** instead of `EventSource`: the header survives, the token never appears in a URL, and reconnect is implemented explicitly by the client (which is required anyway for `Last-Event-ID` catch-up). The server treats the connection as an ordinary authenticated HTTP request — no ticket, no cookie, no special-cased token exchange.

**Response headers.**

```
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

`no-transform` and `X-Accel-Buffering: no` matter because the consolidated platform puts an in-container nginx router in front of the tasks-api child process (`infra/cloud/platform/nginx.conf.template`). The nginx template must set `proxy_buffering off;` (and a read timeout long enough to hold an idle stream) on the tasks-api location, or the router will buffer frames and the stream will appear to hang. This is a required change to `infra/cloud/platform/nginx.conf.template` and is listed in the file scope below.

**Event types.**

| event | payload | meaning |
|---|---|---|
| `hello` | `{ cursor, serverTime }` | first frame; `cursor` is the current `MAX(seq)` |
| `task-change` | `{ cursor, taskIds: string[], kinds: string[], changedAt }` | these tasks changed; refresh only them |
| `resync` | `{ reason, cursor }` | the client missed something it cannot replay — do a full list refresh |
| `heartbeat` | `{ cursor, ts }` | keep-alive comment frame every 15s; carries no change |

The SSE `id:` field is the decimal `seq` of the last change included in the frame, so the browser/library can resume from it.

### 4. Throttling, coalescing and backpressure (AC2)

All of this is **per connection**, applied to the fan-out from the tailer:

- **Coalescing.** Each connection holds a `Map<taskId, kind>` of pending changes. Ten writes to the same task inside one window produce one `task-change` frame listing that task once. Writes to different tasks in the same window are merged into a single frame with several `taskIds`.
- **Delivery limit.** A connection emits at most one frame per `TASKS_API_SSE_MIN_INTERVAL_MS` (default 500ms → ≤2 frames/sec/client). A frame carries at most `TASKS_API_SSE_MAX_IDS_PER_EVENT` (default 200) task ids; beyond that the frame is split across consecutive frames.
- **Bounded queue.** The pending map is capped at `TASKS_API_SSE_MAX_PENDING_IDS` (default 500 distinct ids). On overflow the connection emits a `resync` frame and clears the pending map — it never grows without bound and never silently loses a change (the client is told to reload).
- **Backpressure.** If `res.write()` returns `false` (socket buffer full), the connection does **not** queue more work in memory. It is marked lagging; if it stays lagging past `TASKS_API_SSE_LAG_GRACE_MS` (default 10s), the server closes it with a `resync` reason. The client reconnects with `Last-Event-ID` and catches up from the durable cursor. A slow client therefore costs bounded memory, not unbounded memory.
- **Connection cap.** `TASKS_API_SSE_MAX_CONNECTIONS` (default 100 per instance). Over the cap the endpoint answers `503` with `Retry-After` rather than accepting an unbounded number of long-lived sockets.
- **Rate limit.** The existing `createRateLimit` middleware is applied to the stream route as well, so connection churn is bounded like other API traffic.

### 5. Reconnect and catch-up (AC3)

- The client keeps the last `seq` it saw in a ref and sends it as the `Last-Event-ID` header on reconnect.
- On a request carrying `Last-Event-ID: <seq>`, the server replays cursor rows with `seq > <seq>` (bounded by the same per-frame limits) before resuming live delivery. If the requested `seq` is older than the retained window (or unknown), the server sends `resync` instead — the client then does a full list refresh and continues live. This is the "safe catch-up path".
- Reconnect uses exponential backoff with jitter: 1s → 2s → 4s → … capped at 30s, reset on a successful frame.
- `hello` is always sent first on a new connection, so a client always knows the server's current cursor even when it has nothing to catch up on.

### 6. Client (AC1, AC3, AC5)

New hook `apps/tasks/src/hooks/useTaskChangeStream.js` (sibling of the existing `useTasks.js`), consumed by `useTasks`:

- **Targeted refresh.** On a `task-change` frame the hook calls the **existing** per-task fetch (`refreshTask(id)` → `GET /api/v1/tasks/:id`) for each id in the frame and merges the result into local state. It does **not** call the full-list `fetchTasks(filters)`. A frame with many ids is fetched with a small concurrency limit (e.g. 4 at a time) so a burst does not become a thundering herd against the API.
- **Full refresh only when required:** on `resync`, or when the number of changed ids exceeds `TASKS_UI_SSE_MAX_TARGETED_REFRESH` (default 50) — at that point a full list refresh is cheaper than 50 detail calls.
- **Hidden-tab suppression (preserved).** When `document.visibilityState === 'hidden'`, the stream is closed and no refresh is issued — the existing behaviour of `useTasks`'s `refreshVisibleTasks` guard is preserved. On becoming visible again, the client reconnects with its retained `Last-Event-ID` so the gap is caught up from the cursor; if the cursor is too old, the `resync` path triggers a full refresh. The existing `focus` / `visibilitychange` listeners keep working as they do today.
- **Unsaved edits are never overwritten (AC5).** `apps/tasks/src/useTaskDrafts.js` owns dirty per-task drafts (persisted to `localStorage`). The stream hook must skip the targeted refresh for any task with an unsaved draft — the draft wins, and the incoming change is applied when the draft is saved or discarded. The hook exposes the dirty-id set to `useTasks` rather than reaching into draft state itself.
- **Fallback (AC5).** If the stream cannot be established (network error, `503` over the connection cap, a browser without `ReadableStream` support), the hook falls back to the existing conditional polling path at the slower interval and retries the stream with backoff. Polling remains the safety net; the stream is the fast path. A failed stream must never take the board down.

### 7. Multi-instance correctness (AC4)

- The shared artefact is the `TaskChangeEvent` table. Every instance tails it. A mutation committed on instance A is delivered to a client connected to instance B, because B's tailer reads the same row.
- Restart safety: the cursor is durable, so a restarted instance's clients catch up from the cursor rather than losing the window.
- Production currently runs the consolidated platform as one Fly app with a canary deploy strategy — during a canary deploy two instances are live at once, so this is a real case today, not a hypothetical. Staging runs one machine; the multi-instance path must be proven by test (below), not by staging topology.
- The in-process emitter is explicitly **not** the production design, per AC4.

## File / module scope

**`services/tasks-api`**

- `prisma/schema.prisma` — add `TaskChangeEvent`.
- `prisma/migrations/<ts>_add_task_change_event/migration.sql` — new migration (created by `prisma migrate dev`).
- `src/routes/tasks.ts` — add the cursor insert inside the existing `prisma.$transaction` blocks for create/update/archive; add the comment cursor row on the comment path.
- `src/routes/taskApprovals.ts`, `src/routes/taskAttentionOwners.ts` — cursor rows inside the existing transactions (approval and attention-owner changes are board-visible changes).
- `src/routes/taskStream.ts` — **new**: the SSE route, the per-connection coalescer/throttler, and the `Last-Event-ID` replay logic.
- `src/lib/changeCursor.ts` — **new**: the tailer (start/stop/tick), the pruner, and the `seq` conversion helpers.
- `src/lib/sseConnection.ts` — **new**: the per-connection state machine (pending map, flush timer, backpressure, lag grace, close-with-resync).
- `src/config/env.ts` — the new tunables, all with defaults, validated by the existing zod schema (no new required env var → no new deploy-time gate).
- `src/app.ts` — mount `taskStreamRouter` under `/api/v1/tasks` (already behind `requireAuthenticatedUser`).

**`apps/tasks`**

- `src/hooks/useTaskChangeStream.js` — **new**: the fetch-based SSE reader, reconnect/backoff, `Last-Event-ID` retention, fallback to polling, hidden-tab handling.
- `src/useTasks.js` — wire the stream hook in; keep the polling path as the fallback; skip targeted refresh for dirty draft ids.
- `src/useTaskDrafts.js` — expose the dirty-id set (read-only) to the stream hook.
- `src/tasksApi.ts` — add the stream reader + targeted refresh helpers (reusing the existing `fetchTask`).
- `SPEC.md` — document the new behaviour (the board updates live without polling).

**`infra`**

- `infra/cloud/platform/nginx.conf.template` — `proxy_buffering off;` + read timeout on the tasks-api location so frames are not buffered by the in-container router.
- `docs/systems/tasks.md` — document the endpoint, the event contract, the cursor, the env knobs, and the operational behaviour (this is the durable system doc; the consolidation bias says update the existing doc, do not create a new one).

**`.openclaw`** — none.

## API contract summary

```
GET /api/v1/tasks/stream
Authorization: Bearer <Clerk token>
Last-Event-ID: <seq>          (optional; resume cursor)

200 text/event-stream
id: 41253
event: task-change
data: {"cursor":"41253","taskIds":["<uuid>","<uuid>"],"kinds":["updated","status_changed"],"changedAt":"2026-12-09T01:12:54.980Z"}

id: 41253
event: resync
data: {"reason":"cursor_expired","cursor":"41500"}

: heartbeat
```

Error responses: `401` (unauthenticated, from the existing middleware), `503` + `Retry-After` (connection cap exceeded).

## Test plan

| AC | verification | layer |
|---|---|---|
| AC1 | stream endpoint requires auth (`401` without a credential); authenticated client receives `hello` then `task-change`; the Tasks UI consumes it and reacts | API integration (vitest + supertest) + client unit (vitest) |
| AC2 | coalescing: N writes to one task inside one window → one frame, one id; throttle: frames ≤ 1 per `MIN_INTERVAL_MS`; bounded queue: overflow → `resync`, memory bounded; backpressure: a non-draining socket → no unbounded queue, closed after the lag grace | API integration, with fake timers |
| AC3 | frame payload carries task ids + change kind + cursor; the client issues per-task `GET /api/v1/tasks/:id` and **not** the full-list endpoint; reconnect with `Last-Event-ID` replays only the missed rows; an expired cursor yields `resync` | API integration + client unit |
| AC4 | two API instances over one database: a mutation committed on instance A is delivered to a client connected to instance B; a restart resumes from the cursor | API integration (two app instances, one test DB) |
| AC5 | stream failure → the client falls back to polling at the slower interval and keeps the board working; hidden tab → the stream is closed and no refresh is issued; a task with an unsaved draft is **not** overwritten by a stream refresh | client unit |
| AC6 | all of the above, plus the existing suites still pass | `services/tasks-api` vitest, `apps/tasks` vitest, `apps/tasks` playwright |

**E2E note.** `apps/tasks/test/e2e/` is a Playwright suite. The ideal E2E is "mutate a task in one browser context, observe the change in a second context without a full-list reload". Whether that is proportionate depends on whether the Playwright harness runs against the real tasks-api or a stub: the harness uses `apps/tasks/src/auth/e2eSession.js`, so the API boundary may be stubbed. **If the harness cannot host a streaming API, the fallback is the two-connection integration test above** (one connection mutates, a second connection receives the event over a real SSE connection against a real API), which covers the same production behaviour — the cross-client propagation that E2E would prove — without building a streaming-capable stub. This is recorded *before* implementation so the choice is not made after the fact.

**CI.** The existing `services/tasks-api` and `apps/tasks` vitest suites plus the Playwright suite; no new CI job is introduced.

## Open questions and risks

1. **`LISTEN`/`NOTIFY` as a latency optimisation.** The cursor tailer adds up to `TICK_MS` (250ms) of latency. If that proves visible, Postgres `LISTEN`/`NOTIFY` can *wake* the tailer early — but it still needs a direct (non-pooled) connection and Neon makes that awkward, and the cursor remains the source of truth for catch-up regardless. Deferred; the design does not depend on it.
2. **Does the Neon pooled connection allow the tailer's `SELECT` cheaply?** It is a small indexed query once per 250ms per instance. If Neon egress accounting shows the tailer itself as material, the tick interval can be raised to 500ms–1s and the *client-visible* latency budget re-checked. To be measured after the first production deploy; the measurement method is the same one `f597a4a3` uses for its baseline.
3. **Mission Control adoption.** `apps/mission-control` also polls the Tasks API. It is out of scope; if it adopts the stream later it must not add a second cursor reader — it should be a second *client* of the same endpoint.
4. **Connection cap vs. real usage.** The default 100 connections/instance is a guess against a small team. If it is too low, the `503` + `Retry-After` path makes the client back off rather than fail, but the cap should be re-checked against observed connection counts after the first deploy.
5. **Retention window vs. long-lived idle clients.** A client idle in a background tab for more than 30 minutes will find its cursor pruned and will get `resync` (a full refresh). That is the intended safe behaviour — a full refresh on return is cheap and correct — but it must not be mistaken for a bug.
6. **The stream and `f597a4a3` both change polling behaviour.** If the sibling task lands first and reduces the 3s poll to something slower, this design's fallback path inherits that interval automatically. Both changes are additive to `useTasks`; the conflict risk is low but the two PRs should not both rewrite the same polling block without coordination.

## Approval gate

Implementation starts only after Quinn grants the structured `tech_design` approval on task `a3eaf271-ce86-4362-8a99-6252c4e35ebd`. This document is posted as `[tech-design] <blob URL on this branch>`.
