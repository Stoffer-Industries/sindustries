# Tech design — `9fe43d8f`: tasks-api starts degraded when the database is unreachable, and fails closed only on proven schema drift

**Task:** [`9fe43d8f-bf20-490c-8d0b-082acdd8e88b`](https://tasks.sindustries.dev/tasks/9fe43d8f-bf20-490c-8d0b-082acdd8e88b)
— 💻 *tasks-api: start degraded when the database is unreachable, fail closed only on proven schema drift*
(type `code`, priority `medium`, assignee **Rowan**, status `open`)

**Repo:** `Stoffer-Industries/sindustries` · **File scope of the implementation PR:** `services/tasks-api/` only
**Branch:** `task-9fe43d8f-degraded-startup` · **Worktree:** `/Volumes/WD1/worktrees/rowan/task-9fe43d8f-degraded-startup`
**Base:** `origin/main` @ `8e5564a0` · **Author:** Rowan · **Date:** 2026-12-13 (NZDT)

**Provenance — what this document is.** The task's description already carries the design's *content*: the
seven numbered items of the **Scope (Rowan, 2026-12-09)** block. Quinn **approved that content** at
`2026-12-13T01:20:14.274Z` (`tech_design` approval) and stated explicitly in the approval note:

> This approval covers the DESIGN CONTENT in the task description. The `[tech-design] <url>` marker comment is
> still outstanding and remains Rowan's to post; the code-task gate will not clear until that marker exists.

This document is the **elaboration** of that approved content into an implementable design: the state
machine, the file-by-file change plan, the verification layer for each approved item, and the small number
of decisions that the content leaves genuinely open. **It does not widen the scope.** Where this design
names something the approved scope does not, that is called out explicitly as *not in scope*.

---

## 1. The defect, in the code

`services/tasks-api/src/lib/schemaPreflight.ts` verifies, before the HTTP listener opens, that the
connected database still has every column the generated Prisma client selects on `TaskApproval`
(`PREFLIGHT_MODEL`, `schemaPreflight.ts:47`). It resolves the target schema from the datasource URL
(`?schema=`) and falls back to `current_schema()` (`:171`), reads the column list from
`information_schema.columns` (`:275`), and compares it to the DMMF-derived expectation (`:322`).

The preflight already distinguishes **four** failure classes (`SchemaPreflightFailure`, `:81-85`):

```
'missing_columns' | 'missing_table' | 'unresolvable_schema' | 'query_failed'
```

and `server.ts:58` treats **every one of them as fatal**: it writes a `schema_preflight_failed` event to
stderr and calls `process.exit(1)` (`:58-74`). The listener never opens.

**The incident that exposed this (`tasks-api-production-neon-quota-exhausted-2026-12-08`).** Neon refused
every query with *"Your account or project has exceeded the quota"*. The preflight therefore could not
read the column list — but that failure arrived as `query_failed` (`:363`), a class the startup path
treats as fatal. The child crash-looped (exit 1, restart every 30s) while Fly reported the machine
healthy; the edge returned 502 for every tasks-api request. The outage was total because the API
**disappeared**, not because it degraded.

**The conflation.** "The database could not answer" and "the database answered, and the answer says the
schema has drifted" are different facts, and they must not share a fate:

| Fact | Class | Correct startup behaviour |
|---|---|---|
| The DB refused the query (quota, unreachable, pool timeout) | `database_unavailable` (transient) | retry briefly, then **serve degraded** (503), keep re-verifying in the background |
| The DB answered and the answer shows a missing table / missing columns / unresolvable schema | `missing_table`, `missing_columns`, `unresolvable_schema` (fatal) | **exit 1** with loud, correctly-attributed evidence — exactly today's behaviour |
| The DB answered with an error we cannot classify | `query_failed` (fatal) | **exit 1** — a query/config bug must not be disguised as infra downtime |

The third row matters as much as the first: the approved scope says *"unknown `query_failed` (fatal)"*.
A permissive classifier that turns every unknown error into "degraded" would silently downgrade a real
defect into a permanently-503 service — a worse failure than the one being fixed.

---

## 2. Target behaviour

### 2.1 The readiness state (the single source of truth)

New module `services/tasks-api/src/lib/schemaReadiness.ts` owns one mutable record:

```ts
export type SchemaReadinessStatus = 'verified' | 'unverified';

export interface SchemaReadinessState {
  status: SchemaReadinessStatus;
  /** Machine-readable: 'database_unavailable' | 'startup_retry_exhausted' | 'background_recheck_failed'. */
  reason: string | null;
  /** Human-readable, sanitised (no DSN, no connection string, no credentials). */
  detail: string | null;
  /** ISO timestamp of the transition into the current status. */
  since: string;
  /** Attempt counter for the current status. */
  attempts: number;
  /** ISO timestamp of the most recent verification attempt (null before the first). */
  lastAttemptAt: string | null;
}
```

API: `getSchemaReadiness()`, `markSchemaVerified()`, `markSchemaUnverified(reason, detail, attempts)`.
**Promotion to `verified` is atomic** — one assignment of the whole frozen object, so a reader can never
observe a half-promoted state (no `status: 'verified'` with a stale `reason`).

The module starts in `unverified` with `reason: 'not_yet_verified'`. That is the safe default: the process
has not proved anything yet, so it may not serve task-domain traffic.

**Why a module-level state and not a request-time re-check.** A request-time probe would re-introduce the
exact defect this task removes: the DB recovers, a bare `SELECT 1` succeeds, and the service flips to
green **while the schema is still unverified** (approved item 4 explicitly forbids this — "even if a bare
`SELECT 1` later succeeds"). Readiness is therefore a *fact established by the preflight*, not a
*guess re-derived per request*.

### 2.2 The classifier

`SchemaPreflightFailure` gains one member: `'database_unavailable'`. The classifier reuses
`isDatabaseUnavailableError` from `services/tasks-api/src/lib/databaseErrors.ts` (already on `main`, from
PR #1168) **where the original Prisma error is still in hand** — the two places that build a
`query_failed` error today:

| Site | Today | New |
|---|---|---|
| `resolveTargetSchema` threw (`:331-345`) | `query_failed` | `database_unavailable` when `isDatabaseUnavailableError(error)`, else `query_failed` |
| `collectActualColumns` threw (`:357-371`) | `query_failed` | same split |
| `tableExists` threw (`:377-382`) | swallowed → `exists = false` → `missing_table` | **must be split** — an unavailable DB here would otherwise be reported as a *missing table*, i.e. fatal drift. If the error is an availability error → `database_unavailable`; otherwise keep today's behaviour (treat as not-existing → `missing_table`) |

The third row is a **latent misclassification this design removes**: today a quota outage that hits only
the `tableExists` probe is reported as "the table does not exist", with a migration command in the
message — an operator would apply migrations to a database that is merely unreachable.

`isDatabaseUnavailableError` already covers exactly the right set: `PrismaClientInitializationError`;
`PrismaClientKnownRequestError` with codes `P1000, P1001, P1002, P1008, P1017, P2024, P2037`; and
`PrismaClientUnknownRequestError` whose message matches the provider-text regex (which contains
`exceeded the quota`). **P2022 (missing column) is deliberately absent** — proven drift stays fatal.

**One caveat to state plainly:** the Neon quota error arrived as an *unknown* request error whose only
discriminator is the provider's message text. That text-matching is a standing fragility (it is already
documented in `databaseErrors.ts`), and this design does not weaken it — it relies on it. If the wording
changes, the failure falls back to fatal `query_failed`, which is the **safe** direction (loud failure,
not a silent 503), but the outage then returns. Noted in §7 as a risk with a mitigation, not a blocker.

### 2.3 Startup sequence (approved item 3)

`server.ts:49-95` becomes:

```
start()
 ├─ assertApiPortDbPortPairing(PORT)            (unchanged)
 ├─ for attempt in [0, 1, 2]:                   # immediate, +1s, +2s
 │     try  → assertTaskApprovalSchema()  → markSchemaVerified() → break
 │     catch SchemaPreflightError(reason):
 │        if reason is fatal  → writeFatalToStderr(schema_preflight_failed) → exit 1   # unchanged path
 │        else (database_unavailable) → emit schema_preflight_retry {attempt, delayMs, reason}
 │                                       → sleep(delayMs)  # 0, 1000, 2000
 ├─ if still unverified after 3 attempts:
 │     markSchemaUnverified('startup_retry_exhausted', …)
 │     emit schema_preflight_degraded {attempts: 3, reason: 'database_unavailable'}
 │     DO NOT exit — continue to createApp() and open the listener
 ├─ createApp()
 ├─ changeHub.start()                           (unchanged)
 ├─ app.listen(PORT)                            (unchanged — the listener now opens in degraded mode)
 └─ startSchemaReverificationLoop()              # §2.5, only when degraded
```

The **only** behavioural change to the fatal path is *which* errors reach it. A fatal preflight still
exits 1 with the same structured `schema_preflight_failed` event and the same operator-facing message
(the missing-columns / missing-table messages stay byte-identical — existing tests assert them).

### 2.4 Serving while degraded (approved item 4)

**Health (`/health` and `/api/v1/health`).** While `status === 'unverified'`:

- respond **503** — never 200 — even if a bare `SELECT 1` would succeed right now;
- body keeps its existing shape (`status`, `service`/`version`, `dependencies: { database: … }`) and
  **adds** an additive field `readiness: { status: 'unverified', reason, detail, since, attempts }`;
- `dependencies.database` is `'unavailable'` while the reason is `database_unavailable`;
- the live DB probe is **not** the readiness signal — the handler consults `getSchemaReadiness()` first
  and only falls through to `checkDatabase()` when the schema is verified.

`createHealthHandler` (`src/routes/health.ts`) is the single place that needs to change: it currently
answers 200/503 purely from `checkDatabase()`. The change is a readiness check in front of it, not a
rewrite of it.

**Task-domain routes.** A new middleware `requireSchemaVerified` is mounted on the task-domain routers
**before any Prisma model query** and answers **503** with a machine-readable code (`SCHEMA_UNVERIFIED`)
and a `Retry-After` header. It must be mounted ahead of:

- `tasksRouter` (`app.ts:137`), `taskApprovalsRouter` (`:138`), `taskAttentionOwnersRouter` (`:139`),
  `authSessionRouter` (`:140`), `requiredApprovalsRouter` (`:141`), `tagsRouter` (`:142`),
  `featureTaskAnalyticsRouter` (`:143`).

`/api/v1/tasks/stream` (the SSE route, `src/routes/taskStream.ts:66`, backed by `prismaChangeSource`)
is a special case: it is a long-lived connection that queries Prisma as it opens. While unverified it
must **refuse to open the stream** (503) rather than open a stream that will error on its first
cursor read.

The whole point of this gate is that **no Prisma model query is attempted while the schema is
unverified** — a P2022 storm cannot start, because no model query is made.

### 2.5 Background re-verification (approved item 5)

When the service is degraded, a background loop re-runs the same preflight on a **capped** backoff:

```
attempt 1 → +5s, attempt 2 → +15s, attempt 3 → +60s, attempt ≥4 → every 5 min (capped)
```

Outcomes:

| Outcome | Action |
|---|---|
| verified | `markSchemaVerified()` **atomically**, emit `schema_preflight_verified`, **serve normally without restart**. The readiness gate opens on the next request; no process restart, no dropped listener. |
| fatal drift proven (`missing_table` / `missing_columns` / `unresolvable_schema`) | emit the fatal `schema_preflight_failed` evidence to stderr, `process.exit(1)` — a recovered-but-drifted database must not turn health green before the schema is verified. |
| still unavailable | stay degraded, keep the 503s, emit `schema_preflight_retry {attempt, delayMs, reason}`, keep retrying. |

The loop is `unref()`-able only in the *verified* case; while degraded it must keep the process alive
(the listener is up anyway, so this is belt-and-braces). It is started **only** from the degraded path, so
a healthy service starts no timer at all.

### 2.6 Structured events (approved item 6)

Three new events, plus the existing fatal one:

| Event | When | Payload |
|---|---|---|
| `schema_preflight_retry` | a retryable failure, at startup or in the background | `{service, attempt, delayMs, reason}` |
| `schema_preflight_degraded` | the listener opens in degraded mode | `{service, attempts, reason}` |
| `schema_preflight_verified` | background re-verification succeeds | `{service, attempts, degradedForMs}` |
| `schema_preflight_failed` (existing) | fatal drift | unchanged shape |

**Never** in any event: `DATABASE_URL`, a connection string, a password, a host:port pair, or a raw
provider error object. The `detail` field carries a sanitised, human-readable sentence only. The existing
fatal path already writes `error.message` to stderr — that path is unchanged and out of this task's scope
(it is the *proven drift* path, and operators need it).

---

## 3. File-by-file change plan

| File | Change | Approved item |
|---|---|---|
| `services/tasks-api/src/lib/schemaPreflight.ts` | add `'database_unavailable'` to `SchemaPreflightFailure`; classify the three throw sites; split the swallowed `tableExists` failure | 1, 2 |
| `services/tasks-api/src/lib/schemaReadiness.ts` | **new** — the readiness state, its atomic transitions, `requireSchemaVerified` | 4, 5 |
| `services/tasks-api/src/server.ts` | bounded startup retry (3 attempts, 0/+1s/+2s); degraded path opens the listener instead of exiting; start the background re-verification loop | 3, 5 |
| `services/tasks-api/src/routes/health.ts` | readiness check in front of the live probe; 503 + `readiness` reason while unverified | 4 |
| `services/tasks-api/src/app.ts` | mount `requireSchemaVerified` ahead of the task-domain routers | 4 |
| `services/tasks-api/src/routes/taskStream.ts` | refuse the SSE stream while unverified | 4 |
| `services/tasks-api/test/schemaPreflight.test.ts` | classifier unit tests; existing coverage unchanged | 2, 7 |
| `services/tasks-api/test/schemaPreflight.integration.test.ts` | drift vs unavailability at the DB boundary | 7 |
| `services/tasks-api/test/startupLifecycle.test.ts` | startup retry / degraded listener / 503 behaviour | 3, 7 |
| `services/tasks-api/test/startupPreflight.integration.test.ts` | real startup against an unavailable endpoint | 7 |
| `services/tasks-api/test/health.test.ts` | health 503 + reason while unverified; 200 after promotion | 4, 7 |

**Out of scope (explicitly):** `apps/` (the Tasks UI), `agents/`, `.openclaw/`, the Prisma schema and
migrations, the content-scheduler's own startup path (the task says it "died on the same quota error
through its own startup path, so it is tracked separately" — first trace whether that child has an
equivalent fatal startup check of its own). No new dependency.

---

## 4. Verification plan (approved item 7)

**Classifier (unit).** A table-driven test over synthetic Prisma errors:

| Input | Expected classification |
|---|---|
| `PrismaClientInitializationError` | `database_unavailable` |
| `PrismaClientKnownRequestError` P1000/P1001/P1002/P1008/P1017/P2024/P2037 | `database_unavailable` |
| `PrismaClientUnknownRequestError` "…has exceeded the quota" | `database_unavailable` |
| `PrismaClientUnknownRequestError` with unrelated text | `query_failed` (**fatal**) |
| `PrismaClientKnownRequestError` P2022 | `missing_columns` (**fatal**) |
| `tableExists` probe fails with a P1001 | `database_unavailable` (**not** `missing_table`) |
| `tableExists` probe fails with an unrelated error | `missing_table` (today's behaviour) |

**Startup lifecycle (unit, fake timers).**

1. Three transient failures → the listener still opens; three `schema_preflight_retry` events with
   delays `0 / 1000 / 2000`; one `schema_preflight_degraded`.
2. A fatal failure on the first attempt → **no** listener, exit 1, `schema_preflight_failed` written
   (today's behaviour, unchanged).
3. A fatal failure on the *second* attempt (transient, then fatal) → exit 1, no listener.

**Request behaviour (unit).**

4. While unverified: `/health` → 503 with the reason — **and** a fake DB probe that would succeed does
   **not** flip it to 200 (this is the explicit "even if a bare SELECT 1 later succeeds" clause).
5. While unverified: a task-domain route → 503 `SCHEMA_UNVERIFIED`, and the fake Prisma client's query
   method is asserted **not** to have been called (no P2022 storm).
6. While unverified: `/api/v1/tasks/stream` → 503, no stream opened.
7. After a successful background re-verification: `/health` → 200, and a task-domain route reaches the
   router — **without a process restart** (assert the same process instance served both).

**Background re-verification (unit, fake timers).**

8. transient → success: readiness flips to `verified`, `schema_preflight_verified` emitted, service
   serves normally, no restart.
9. transient → `missing_columns`: fatal evidence logged, process exits 1 (a recovered-but-drifted
   database must not go green).
10. transient → unknown `query_failed`: fatal, exit 1 (the "unknown stays fatal" rule, in the background
    path as well as the startup path).
11. persistent unavailability: stays 503, keeps retrying on the capped backoff, no exit.

**Integration (DB boundary).**

12. An **unavailable Postgres endpoint** (a closed port): the preflight classifies `database_unavailable`,
    the listener opens, `/health` → 503 with the reason, a task-domain route → 503, and no Prisma model
    query is attempted.
13. A **real drifted schema** (a column dropped from `TaskApproval`): the preflight classifies
    `missing_columns`, names the column and the migration that adds it, and the service exits 1 — the
    2026-10-23 behaviour, preserved.

**No E2E.** No approved item is a user-visible app flow; the behaviour is entirely service-startup and
route-level, so route-level unit tests plus a DB-boundary integration proof are the right verification
layer. Recorded as a decision, not an omission.

---

## 5. AC-by-AC verification matrix

| Approved item (task description) | Design section | Verification |
|---|---|---|
| 1. Reuse `isDatabaseUnavailableError` (#1168) where the original Prisma error is held | §2.2 | classifier unit tests (table above) |
| 2. Split `database_unavailable` (transient) from `missing_table`/`missing_columns`/`unresolvable_schema`/unknown `query_failed` (fatal); keep the P2022 protection | §1, §2.2 | classifier table; P2022 stays `missing_columns` |
| 3. Bounded startup retry (3 attempts: immediate, +1s, +2s), then open the listener schema-unverified instead of exiting | §2.3 | startup lifecycle 1–3 |
| 4. While schema-unverified: health → 503 with an explicit readiness reason **even if a bare SELECT 1 later succeeds**; task-domain routes → 503 **before** Prisma model queries | §2.4 | request behaviour 4–6 |
| 5. Background re-verification with capped backoff; atomic promotion without restart; verified drift → fatal exit; continued unavailability → stay degraded | §2.5 | background re-verification 8–11 |
| 6. Structured events `schema_preflight_retry` / `_degraded` / `_verified` (+ existing fatal), carrying attempt/delay/reason, never connection strings | §2.6 | event assertions in 1, 8, 10; no-DSN assertion on every emitted payload |
| 7. Classifier tests, startup lifecycle, background recheck, unchanged existing missing-column/table coverage, integration proof with an unavailable Postgres and a real drifted schema | §4 | §4 items 1–13 |

---

## 6. Decisions for Quinn (four, all small)

**D1 — where the readiness gate sits relative to authentication.**
*Recommendation:* mount `requireSchemaVerified` **after** `requireAuthenticatedUser` and before the task
routers. Rationale: `requireAuth.ts` verifies the credential **without touching the database** (verified
in the current source — no Prisma import), so an anonymous caller still gets `401` while degraded, and the
envelope contract only changes for callers who would otherwise reach the routers. The alternative (gate
*before* auth) answers 503 to everyone, including anonymous callers — a larger visible contract change for
no additional protection.

**D2 — the degraded health body's shape.**
*Recommendation:* keep `status` / `service` / `version` / `dependencies` **exactly** as they are and **add**
one additive field `readiness: { status, reason, detail, since, attempts }`. The envelope stays stable for
existing consumers; the new field is what makes the 503 diagnosable. `dependencies.database` stays
`'unavailable'` while the reason is `database_unavailable`. The alternative (a new `status` value such as
`'degraded'`) would break any consumer that switches on `status === 'ok' | 'error'`.

**D3 — the background re-verification backoff.**
*Recommendation:* 5s → 15s → 60s → every 5 min, capped. Rationale: fast enough to recover from a
transient blip without a deploy, slow enough not to hammer a quota-limited database. The alternative (a
flat 30s) doubles the recovery time and the query volume on a database that is already refusing queries.

**D4 — the SSE stream while unverified.**
*Recommendation:* refuse to open `/api/v1/tasks/stream` with 503 while unverified. It reads Prisma on
connect, so it cannot be allowed to open against an unverified schema; letting it open would recreate the
error storm this task removes, one long-lived connection at a time.

---

## 7. Risks

- **R1 — provider-text classification.** The Neon quota error is recognised by message text. If the wording
  changes, the outage returns (fatal, loudly — the safe direction). Mitigation: the classifier keeps the
  `PrismaClientInitializationError` and the known P-code list as the primary signals; a *new* transient
  provider error is added to `DATABASE_UNAVAILABLE_CODES`/the regex when it is observed. This is the same
  fragility `databaseErrors.ts` already documents; this design does not widen it.
- **R2 — a degraded instance is a 503 for every task-domain caller.** That is the intended trade: a visible
  503 with a reason beats a 502 from a crash-looping child. It must be visible on the deploy dashboard.
- **R3 — the background loop is a new periodic query source.** While degraded it queries the database every
  ≤5 minutes. Against a quota-limited database that is negligible, but the backoff is capped and the loop
  stops the moment verification succeeds.
- **R4 — a long-degraded instance that later proves drift exits 1.** That is intended (item 5), but it means
  the *instance* dies rather than the service being marked unhealthy; the supervisor restarts it and the
  fatal evidence is in the logs. The restart does not lose the degradation state because the state is
  re-established at startup (and re-classified as unavailable, not as drift, if the DB is still refusing).
- **R5 — `tableExists` currently swallows its error.** Splitting it (§2.2) changes the error message for
  the "table missing" case in one edge: a `tableExists` probe that fails with a *non*-availability error
  still reports `missing_table` as today.
- **R6 — the merge hold applies here too.** Any merge of `services/tasks-api` triggers a Fly release, and
  a release of the instrumented route voids the one-shot AC1 capture for `f597a4a3`
  (capture fires `2026-12-13T13:28:45Z` = `2026-12-14 02:28:45 NZDT`). This branch is **documentation
  only** and merges nothing now; the implementation PR must respect the same hold window and the same
  three-part tripwire.

---

## 8. Coordination

- **PR #1168** (merged as `1f3ff19a`, not yet released) is the same distinction one layer up: DB-aware
  `/health` and the 503 `DATABASE_UNAVAILABLE` mapping. This design **builds on** it and reuses its
  classifier rather than inventing a second one.
- **`0d017d05`** ("Capacity gate over-counts an implementer's `doing` tasks") is unrelated to this task
  but is the reason the task-lobster reported a capacity fingerprint on this task's sibling. It does not
  gate this work.
- **No `agents/` file is touched**, and no `.openclaw/` boundary changes. The task's scope boundary is
  Tasks-API-only and this design keeps it.
