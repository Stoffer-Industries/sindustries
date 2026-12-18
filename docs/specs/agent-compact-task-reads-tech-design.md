---
status: draft
task_id: feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c
product_spec: brain/tasks/specs/open/agent-read-projection-and-derived-comment-facts-2026-12-16.md
shipped_pr: null
shipped_date: null
---

# Compact task reads for automation clients — Tech Design

## Links and delivery coordinates

- **Repo:** `Stoffer-Industries/sindustries` (the workspace repo 404s on PR and
  check-run calls for this repo — every GitHub call in this task targets the
  canonical repo).
- **Task:** `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c` — "💻 Compact task reads for
  automation clients (agent-driven Neon egress)". Status `open`, assignee Rowan,
  priority `urgent`, `blocked=false`, `dependencyBlocked=false`.
- **Product spec (brain):**
  `brain/tasks/specs/open/agent-read-projection-and-derived-comment-facts-2026-12-16.md`
  (status: Draft). The spec is in the **workspace** repo, not in this one; the
  intent is quoted below so this design stands on its own.
- **Branch:** `task-feb028e2-compact-task-reads`
- **Worktree:** `/Volumes/WD1/worktrees/rowan/task-feb028e2-compact-task-reads`
  (created from `origin/main`; the design lands on the implementation branch —
  no separate design PR).
- **Service owner:** `services/tasks-api` (the Tasks API owns the task domain
  and the compact-read contract).
- **Automation readers (consumers, same repo):**
  `agents/skills/ops/tasks-api/scripts/agent_task_queue.py`,
  `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py`,
  `agents/skills/ops/tasks-api/tasks_api_client.py`.
- **Prior art already in the tree:**
  `GET /tasks/:id/workflow-projection`
  (`services/tasks-api/src/routes/tasks.ts:676`, task `f597a4a3` slice 2) and
  the list-route conditional reads
  (`services/tasks-api/src/routes/tasks/_etag.ts`).
- **Measurement record:** `docs/ops/tasks-neon-egress-measurement.md`
  (task `f597a4a3`) — the closed-24-hour Neon egress method AC7 must reuse.
- **PR:** pending.

## Product intent summary

Quoted from the brain spec:

> Automation clients (the feature-task lobster, the per-agent queue scanners,
> the analytics scripts) can pick and advance tasks from a compact task response
> that carries the derived facts they act on and none of the comment prose they
> never read, so production Neon egress measured over a closed 24-hour window
> falls from ~30 GB/month to at or below 10 GB/month while every automation gate
> keeps its current verdict.

The spec's ACs are the seven in the task description. The spec also states the
sequencing rule this design keeps: **shrink payload before adding caching** —
payload size is fully under our control; cache hit rate in a write-heavy fleet
is not.

## Current-state gap

1. **The detail route ships the whole thread.**
   `GET /tasks/:id` (`services/tasks-api/src/routes/tasks.ts:640-651`) includes
   `comments: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }` — every comment
   on the task, in order, plus `approvals`, `attentionOwners` and the dependency
   include. The busiest production task measured 2026-12-16 is **85 186 B** of
   detail for **3 136 B** of compact projection: a 27x ratio, and the automation
   fleet pulls the 85 KB side.
2. **The readers still fetch full detail.** `agent_task_queue.py` reads the
   detail route for every task it inspects and then derives seven comment facts
   from the thread it just downloaded (`_projection_texts`,
   `agent_task_queue.py:234-264`).
3. **The compact route exists but still ships prose.**
   `loadWorkflowProjection` (`services/tasks-api/src/routes/tasks/_workflowProjection.ts:283-345`)
   loads only the delivery-evidence-filtered comments — good — but
   `projectionComment` (`:262-277`) maps each of the two comments **with its
   body**, so the projection ships two comment bodies today. AC1 requires that
   an automation client learn the facts **without receiving any comment text**.
4. **The compact route carries no spec fields.** The projection returns `id`,
   `title`, `status`, `taskType`, `priority`, `assignee`, `blocked`,
   `dependencyBlocked`, `tags`, `updatedAt`, the five derived facts,
   `approvals`, `attentionOwners` and `workflowGates` — but **not `description`
   and not `specChecksum`**. The spec-reading gates read the description, so
   migrating a reader onto the projection alone would blind it.
5. **Only the list route is conditional, and its validator is global.**
   `_etag.ts` builds `W/"<contract>-<revision>-<policy-hash>-<query-hash>"`
   over `TaskListRevision` — a **singleton** row bumped by database triggers on
   any summary-visible task or tag change
   (`services/tasks-api/prisma/schema.prisma:305-320`). A global revision is
   correct for a board that polls the whole collection, but for per-task
   compact reads it means **every fleet write invalidates every reader** — the
   near-zero hit rate the spec calls out, and AC4 is unsatisfiable against it.

## Ownership boundary check

**Natural source of truth: the API-owned contract.** The task domain, the
comment thread, the approval rows, the attention stack and the delivery-evidence
vocabulary all live in `services/tasks-api` + Neon. The automation readers are
consumers of that contract; they must not re-derive task state locally, and
there is no UI-local state, no second source of truth, and no new cache tier
introduced by this design.

**Durable boundary, not an interim shim.** The spec's notes describe the
building blocks as already existing. This design finishes them at their durable
boundary rather than adding a parallel one:

| Decision | Durable call | Shim rejected | Why |
|---|---|---|---|
| How a reader gets the spec fields | Extend the projection with `description` + `specChecksum` (two columns on the task row) | A second scoped read route per reader | Two round trips per task doubles request count and re-creates the per-read cost this task exists to remove |
| How comment prose leaves the payload | Server returns structured facts; client consumes facts | Client truncates / slices the body it already downloaded | Truncating keeps the bytes on the wire and keeps a text-shaped contract that a future reader will parse again |
| How the conditional read is scoped | Per-task durable revision rows (`TaskProjectionRevision`), mirroring the existing trigger-bumped `TaskListRevision` | One global revision bump | A global bump makes the hit rate ≈ 0 in a write-heavy fleet and cannot satisfy AC4 at all |
| Where the gate verdicts live | Unchanged: the existing delivery-evidence tag vocabulary and the same helpers the detail route uses | A second tag vocabulary for the compact path | The spec's non-goals forbid redesigning the marker set; two vocabularies would make AC5 unverifiable |

**Nothing here changes the visible board.** The list route, its summary payload
and its global validator are untouched (AC6).

## Implementation plan and file/module scope

Four slices, each mergeable on its own, sequenced so that **every intermediate
state is a working system** (no slice leaves a reader blind):

### Slice 1 — server: give the compact route the spec fields (additive)

**Files**

- `services/tasks-api/src/routes/tasks/_workflowProjection.ts` — add
  `description` and `specChecksum` to the projection payload, taken from the
  same `mapTask` result the route already computes (no extra query).
- `services/tasks-api/test/workflow-projection.integration.test.ts` — assert
  both fields are present and equal to the detail route's values for the same
  task.

**Why first:** the client migration in slice 2 is blocked until a reader can
get the description from the compact route. The fields are additive, so the
older readers are unaffected.

### Slice 2 — client: move the automation readers onto the compact route

**Files**

- `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` — hydrate each
  task from `GET /tasks/:id/workflow-projection` instead of the detail route;
  keep the existing projection-hydration fallback and the
  `taskProjectionOmissionCount` ledger semantics unchanged (omission must stay
  0 for a pass to be admissible). The facts the reader acts on travel with
  the projection: `deliveryUrls` (the delivery-evidence URLs, slice 3a) and
  `techDesignRef` (the tagged `[tech-design]` value, slice 3a) are **values**,
  not booleans — the reader must never re-derive them from a body it no
  longer receives.
- `agents/skills/ops/tasks-api/tasks_api_client.py` — the compact fetch helper
  already exists (`get_workflow_projection`, `tasks_api_client.py:594`); it
  gains the spec fields it needs and no new route call.
- `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py` — read
  the design fact from the projection rather than from comment text: the
  tagged value comes from **`techDesignRef`** (slice 3a), the first non-empty
  tagged value over the detail route's `(createdAt asc, id asc)` order.
  `hasTechDesign` is a boolean and cannot print a link, so the scanner reads
  the VALUE field, and it falls back to the detail route when the projection
  does not carry it — a server that predates slice 3(a) cannot produce an
  empty pending queue.

**Verification:** a differential run of the readers over the production task
set, before and after, must produce **identical** verdicts (AC5) and identical
classification output (the queue's JSON is the comparison artefact).

**The differential covers THREE readers, not one.** AC5 names
`agent_task_queue.py` (the queue classifier) and
`pending_tech_design_approvals.py` (the slice-2 scanner), and slice 3 adds a
third read the differential must not miss: the **URL loss** — the
delivery-evidence URLs the queue used to pull out of the comment body. The
recorded run (`docs/ops/tasks-compact-projection-ac5-differential.md`) covers
the **queue reader only**: it compares `classify_task()` over the live task
set, detail hydration against projection hydration. The slice-2 scanner's
pending-approval output and the slice-3 linked-PR set are **not yet in it**,
and AC5 stays unchecked until they are. Slice 1 kept the bodies, so the
recorded run exercises neither.

**Boundary note:** the running scanners execute from the **workspace** checkout
of this repo (`~/.openclaw/workspace/codebases/sindustries/…`), so a client
change is live only after the workspace repo syncs this commit. The server
change is live on deploy. The design keeps the client compatible with the
pre-slice-3 server, so the two can land in either order.

### Slice 3 — server: drop comment bodies from the compact route (AC1's "no comment text")

**Files**

- `services/tasks-api/src/routes/tasks/_workflowProjection.ts` —
  `projectionComment` stops emitting `body` and instead emits the **derived
  facts** a reader acts on: `kind` (`progress` | `delivery`), `id`, `author`,
  `createdAt`, `updatedAt`, and the marker class the delivery-evidence rule
  already computes (`hasDeliveryMarker`, `hasTechDesign`,
  `hasTechDesignWaiver` stay as they are). The **value** facts ride with
  them, because a reader acts on a value and not on a class:
  `deliveryUrls` (the delivery-evidence URLs, slice 3a), `techDesignRef` (the
  tagged `[tech-design]` value, slice 3a) and `reportsMissingDelivery` (the
  checklist verdict, slice 3b). All three are named in the field table below
  and in the slice-2 file list above, so both slices are buildable from this
  document alone.
- `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` — `_projection_texts`
  (`:234-264`) currently **synthesises comment strings** from the projection's
  booleans to feed the gate logic. It is replaced by consuming the structured
  facts directly, so the client no longer needs text it never reads. The two
  facts the reader acts on — `deliveryUrls` (the delivery gate and the
  linked-PR set) and `techDesignRef` (the server-new discriminator) — are read
  as fields.
- `services/tasks-api/test/workflow-projection.test.ts` — assert no comment
  body is present in the response.

**Boundary note (the second client change):** as in slice 2, the running
scanners execute from the **workspace** checkout of this repo
(`~/.openclaw/workspace/codebases/sindustries/…`), so this client change is
live only after the workspace repo syncs this commit. **Any slice-2/3
verification run must be executed FROM that workspace checkout** — a run
against a worktree or a fork measures a reader that is not the one that runs.

**Ordering constraint (important):** the server must not remove `body` before
the client reads facts. Land in this order: **(a)** server adds the structured
facts while keeping `body`; **(b)** client switches to the facts; **(c)** server
removes `body`. Each step is independently deployable and each intermediate
state is correct. Steps (a) and (b) are one PR; step (c) is the next.

#### Slice 3(a) as implemented — the two facts this slice did not enumerate

The design above says the comment fields become `kind` + `markerClass`. Two
readers need one more field each, and the design's own "the client reads the
facts, not the prose" rule is what makes them visible:

1. **`deliveryUrls` — the URL, not the marker.** The queue's delivery gate
   does not act on a marker class; it acts on a URL. `_delivery_urls`
   (`agent_task_queue.py:286`) finds them in the delivery comment's BODY, and
   `fetch_linked_delivery_prs` (`:1435`) turns them into the linked-PR set the
   queue hydrates. `[implementer-prs]` names a vocabulary;
   `https://github.com/.../pull/N` names the PR. **A marker class is not a
   URL**, so the projection must ship the URLs too.
2. **`techDesignRef` — the tagged VALUE, not the boolean.** The projection
   carried `hasTechDesign` only, but `pending_tech_design_approvals.py`'s
   entire output is the tagged value (`tech_design_url` → the text after
   `[tech-design]`). A boolean cannot print a link.

**Who owns the URL rule — a decision that changed.** The earlier
`tasks-api-compact-workflow-projection-tech-design.md` (task `f597a4a3`)
decided: *"the client keeps its own URL regex: the server returns the comment
text, the client extracts URLs, so there is one source of truth for the
regex."* That was right **while the body was still shipped**. Slice 3(c)
removes the body, so the URL has to be a fact the server ships, and the rule
has to move with it.

The resolution keeps ONE expectation rather than one implementation:

- the **server** owns the extraction (`extractDeliveryUrls`) and the tagged
  value (`taggedValue`);
- the **client** keeps its copy ONLY as the detail-path fallback (a
  detail-hydrated task still carries the body);
- both are pinned to the **same expectation table** by
  `services/tasks-api/test/workflow-projection-facts.test.ts` and
  `agents/skills/ops/tasks-api/tests/test_projection_fact_parity.py`, so a
  change to one that the other does not follow fails a test on the side that
  moved.

**The tech-design value's rule is the client's `tech_design_url` rule** — the
FIRST NON-EMPTY tagged value, over the detail route's `(createdAt asc, id
asc)` order — not the raw `tagged_values` rule (which keeps empty
remainders). The SQL therefore selects the earliest tech-design comment whose
remainder is non-empty. The parity test caught this: the first draft of the
expectation table asserted `tagged_values` semantics, which is a different
rule from the one the reader uses.

#### Slice 3(b) as implemented — the client reads the facts

Slice 3(a) shipped the facts; this slice moved the READERS onto them. The
client no longer reads prose: every comment-derived fact a reader acts on
now arrives as a field.

**One entry point.** `_comment_facts(task)`
(`agents/skills/ops/tasks-api/scripts/agent_task_queue.py`) is the only way
the classifier learns anything about the comment thread. It resolves three
shapes:

1. a **detail-hydrated** task — the facts are derived from the thread;
2. a **structured projection** — the facts are the fields the server
   shipped (slice 3a);
3. a **legacy projection** (a server that predates slice 3a) — the facts are
   rebuilt from the older booleans, exactly as before.

The third path is what keeps the client and the server deploy-order
independent: the client can land before the server ships the facts, and the
verdict does not move either way. The discriminator is the PRESENCE of
`techDesignRef` — slice 3a added it, so its presence says the server is new
enough.

**One more fact was needed, and the design did not list it.** The
classifier's checklist rule reads the LATEST PROGRESS COMMENT's body for the
string `missing `[implementer-prs]``. That is a fact, not a piece of prose,
so slice 3(a) was not enough: the server now ships
`latestProgressComment.reportsMissingDelivery` — the same case-insensitive
substring test, computed from the same body. This is the third rule to move
across the boundary, so it is pinned the same way: the expectation table in
`services/tasks-api/test/workflow-projection-facts.test.ts` and
`agents/skills/ops/tasks-api/tests/test_projection_fact_parity.py`.

**The tech-design reader moved too.**
`pending_tech_design_approvals.py` reads `techDesignRef` and hydrates from
the compact projection, so it stops pulling whole comment threads for one
tagged value. It falls back to the detail route when the projection does not
carry the fact, so a server that predates it cannot turn into an EMPTY
pending queue.

**The slice 3(c) rehearsal.** The golden corpus now builds the structured
projection with EVERY comment body removed, and the classification must be
identical to the detail route's. That test is the proof that no reader still
reads prose — and it is the guard that makes slice 3(c) a deletion rather
than a migration.

**What the typecheck gate does and does not prove.** The typecheck gate
(`npm run typecheck:gate`) is a **ratcheting baseline** — it compares against
`services/tasks-api/typecheck-baseline.json` — not a hard `tsc --noEmit`. A
reader that reached for `.text` on the projection comment would introduce a
NEW TS2339 and fail the ratchet, so the guard holds against a *new* error; it
does not make the package "unable to compile". The proof that no reader reads
prose is therefore the body-free golden corpus above plus the client-side
unit tests, and the ratchet is the backstop, not the argument.

#### Slice 3(c) as implemented — the body is gone

The server no longer emits the comment body on the two projection comments.
`projectionComment` builds the comment object itself instead of going through
`mapTaskComment` (which carries `text`), so a projection comment is
`{id, author, createdAt, updatedAt, kind, markerClass, deliveryUrls,
reportsMissingDelivery}` — facts only. The TYPE pins it: a read of `.text`
on the projection comment is a TS2339 (`Property 'text' does not exist`), so
a reader that still wants the prose cannot typecheck against the contract.
The gate itself is a **ratcheting baseline**, not a hard `tsc --noEmit` — see
"What the typecheck gate does and does not prove" above — so a new `.text`
read fails the ratchet rather than making the package unable to compile; the
proof that no reader reads prose is the body-free golden corpus plus the
client-side unit tests, and the ratchet is the backstop.

Three things had to be true before this deletion was safe. Two are code facts
and are measured; the third is a DEPLOYMENT fact and it is the one that
shaped the rollout.

1. **No reader reads prose.** The client reads the facts
   (`_comment_facts`), and the rehearsal test classifies the seeded board
   with every comment body removed and gets the detail route's verdict, task
   for task.
2. **No consumer outside the client reads the body.** `latestProgressComment`
   and `latestDeliveryComment` are read in exactly three places in the repo,
   and all three are tests that now assert the facts instead of the prose.
3. **Every reader is live before the body disappears.** NOT satisfied by the
   code — see below.

**The deployment order is a real constraint, and it is not the code's to
satisfy.** The live client is the canonical checkout
(`~/.openclaw/workspace/codebases/sindustries`), fast-forwarded by the
openclaw-edge webhook on push to `main`. On 2026-12-18 that checkout sat at
`9c7b1a6b` — the PRE-slice-3(b) client, which reads the projection's comment
TEXT (`_projection_texts` → `_projection_comment_text`). A server that drops
the body while that client is live degrades SILENTLY: the delivery URLs are
lost, so the linked-PR set the queue hydrates is empty; the checklist verdict
is lost, so a task whose checklist reports the delivery missing stops
classifying as actionable. Neither failure raises — the queue just reports
something different.

The production platform deploy is AUTOMATIC on a green merge to `main`
(`ci.yml` → `deploy-platform-production`, gated on the `platform` path
filter, which includes `services/tasks-api/**`), and the webhook that
fast-forwards the checkout fires on the SAME push. A single merge that ships
both the client migration and the body removal therefore leaves the order
between them to two independent jobs, and the failure mode of losing that
race is a silent verdict change.

**So the body removal lands in its OWN merge.** The client migration (slices
1, 3(a), 3(b)) merges first; the canonical checkout is then verified to
carry `_comment_facts`; only then does the body removal merge. The removal
is the only step in this task that can break a reader that has not migrated
yet, so it gets the one merge whose order is deliberate rather than raced.

### Slice 4 — server: conditional reads on the compact route, scoped per task (AC3, AC4)

**Files**

- `services/tasks-api/prisma/schema.prisma` — new model
  `TaskProjectionRevision` (`taskId String @id`, `revision BigInt @default(0)`,
  `updatedAt DateTime @updatedAt`), bumped by **database triggers** on the same
  writes the list trigger watches (task fields, comments, approvals, attention
  owners, gates) but keyed **per task**.
- `services/tasks-api/src/routes/tasks/_etag.ts` — add a per-task validator
  builder alongside the list one: `W/"tasks-projection-v1-<revision>"`, weak
  comparison per RFC 9110, unknown/malformed tags are cache misses and never
  false matches. The existing list contract is unchanged.
- `services/tasks-api/src/routes/tasks.ts` — the projection route reads its own
  revision row, sets `ETag`, and answers `304 Not Modified` (no body) when the
  request's `If-None-Match` matches. A missing revision row is a **deploy
  defect**, not a cache miss — the same rule the list route already applies
  (`tasks.ts:310-316`): answering without a validator would let a client hold
  a stale read forever.
- `services/tasks-api/src/routes/tasks/_etag.ts` + the write paths — bump the
  per-task revision inside the same transaction as the mutation (trigger-based,
  so it covers API writes, repair scripts and every deployed instance).

**Why per task and not global:** AC4 ("a write to one task does not invalidate
a cached compact read of a different task") is unsatisfiable against a global
revision, and the global revision also makes the fleet's own writes
over-invalidate the readers, which is the hit rate the spec warns about.

### Slice 5 — measurement and documentation

- `docs/ops/tasks-neon-egress-measurement.md` — record the **after** window:
  a closed 24-hour UTC window read from the same route, the same metric and
  the same 24-bucket length as the baseline, with the per-bucket series
  retained (the series expires seven days after its window starts), read
  against the documented band (**−25.6 % / +29.5 %** across comparable
  24-hour totals) and never as a point estimate.
- `docs/systems/tasks.md` — the compact route's contract, the per-task
  validator and the client migration are durable system facts and belong in
  the system doc, not only here.

## Data model and API contract changes

### `GET /tasks/:id/workflow-projection` — response shape

| Field | Today | After |
|---|---|---|
| `id`, `title`, `status`, `taskType`, `priority`, `assignee`, `blocked`, `dependencyBlocked`, `tags`, `updatedAt` | present | unchanged |
| `description`, `specChecksum` | **absent** | **added** (slice 1) |
| `hasTechDesign`, `hasTechDesignWaiver`, `hasDeliveryMarker` | present | unchanged |
| `latestProgressComment` / `latestDeliveryComment` | `{id, author, body, createdAt, updatedAt}` | `{id, author, createdAt, updatedAt, kind, markerClass, deliveryUrls}` — **no `body`** (slice 3) |
| `reportsMissingDelivery` (on the progress comment) | **absent** | **added** — the checklist verdict the classifier read out of the body (slice 3b) |
| `techDesignRef` | **absent** | **added** — the tagged value of the `[tech-design]` comment (slice 3a) |
| `approvals`, `attentionOwners`, `workflowGates` | present | unchanged (same helpers, same rows as the detail route) |
| `ETag` header | absent | `W/"tasks-projection-v1-<revision>"` (slice 4) |
| `If-None-Match` request header | ignored | honoured, weak comparison; matching tag → `304` with no body (slice 4) |

The detail route `GET /tasks/:id` is **not** changed by this task. Its contract
stays exactly as it is, so the visible board and any human-facing consumer are
unaffected.

### Durable revision table

`TaskProjectionRevision` (per task) sits next to the existing
`TaskListRevision` (global, list path). The list row keeps its singleton
semantics; the new row is keyed by task id and is bumped by triggers inside
the same transaction as the mutation.

## Rollout and rollback

- **Server slices 1, 3(a), 3(c), 4** deploy independently of the client change;
  each is additive or removal-after-adoption, and each has a trigger-based
  rollback (revert the migration and the route change).
- **Slice 2 (client)** is reversible by pointing the readers back at the detail
  route — one flag in the reader, no server rollback needed. The client keeps
  working against the pre-slice-3 server (it does not require the new fields),
  so the deploy order of server and client is free.
- **The board is never in the blast radius:** the list route, its payload and
  its global validator are untouched, and the new table is additive.
- **Measurement before the claim:** AC7 is only claimed after the closed
  24-hour window has been read and recorded in
  `docs/ops/tasks-neon-egress-measurement.md`. No partial-window read is
  reported as an after-window.

## Acceptance-criterion verification matrix

| AC | Verification | Layer | Artefact |
|---|---|---|---|
| **AC1** — facts available without comment text | Integration: assert the projection response carries stage, owner, gates, dependency state and the design/delivery/waiver facts and contains **no comment body**; a reader-side unit test asserts the same facts are derivable client-side | integration (`services/tasks-api/test/workflow-projection.integration.test.ts`, `workflow-projection.test.ts`) + unit (`agents/skills/ops/tasks-api/tests/`) | test output; the projection payload itself |
| **AC2** — compact ≥ 10x smaller | Byte measurement of `GET /tasks/:id` vs `GET /tasks/:id/workflow-projection` for the busiest production tasks, comparing against the recorded 85 186 B / 3 136 B baseline | script + integration | a repeatable measurement script in `agents/skills/ops/tasks-api/scripts/` and its recorded output |
| **AC3** — repeat read transfers no body; changed task returns fresh content | Integration: read a task, re-read with `If-None-Match` → `304` and **zero** body bytes; mutate the task, re-read with the same validator → `200` with the fresh content | integration | test output |
| **AC4** — a write to one task does not invalidate another's cached read | Integration: read task A (etag A), write task B, re-read A with etag A → `304`; re-read B → `200` with fresh content | integration | test output |
| **AC5** — gate verdicts unchanged | Differential: run the readers (`agent_task_queue.py` classification, `pending_tech_design_approvals.py`) over the **production task set** before and after the change and compare the verdict sets element-wise; they must be identical | script (differential over production fixtures) | before/after JSON verdict sets |
| **AC6** — the visible board is unaffected | The board's own list route is byte-for-byte unchanged (no diff in the list handler, payload keys or validator format) **and** the board's monthly egress stays within **20 % of 108.8 MB** in the same measurement window | integration (board list contract test) + egress measurement | test output + the egress record |
| **AC7** — production Neon egress ≤ 10 GB/month over a closed 24-hour window | Reuse the method in `docs/ops/tasks-neon-egress-measurement.md`: a closed 24-hour UTC window read from the same Neon route/metric/length, per-bucket series retained, compared against the baseline band (−25.6 % / +29.5 %) and against the 10 GB/month ceiling, with the method recorded | manual measurement (documented, repeatable) | the recorded before/after windows in `docs/ops/tasks-neon-egress-measurement.md` |

**E2E note:** AC1–AC5 and AC7 are API/automation surfaces with no user-visible
app flow, so E2E is not the right layer; the matrix names the integration,
unit and script layers explicitly instead, and AC6's user-visible half (the
board) is covered by the board's own contract test plus the egress record.

## Risks and resolved decisions

1. **The client reads comment prose today because the facts are shaped like
   strings.** `_projection_texts` reconstructs comment text from booleans
   because that is what the projection shipped. Resolved: the server returns
   structured facts (slice 3) and the client consumes them. The intermediate
   step (facts added, bodies still present) exists so no deploy breaks a
   reader.
2. **A per-task revision table is more schema than a hash.** Resolved: the
   house already owns this pattern (`TaskListRevision` + triggers), and a
   payload-hash validator would still pay the full read to compute the hash —
   it saves bytes but not work, and it silently invalidates on every payload
   shape change. The explicit revision plus a contract version is the durable
   form.
3. **The readers run from the workspace checkout, not the deployed repo.**
   The client migration is live only after the workspace repo syncs. Resolved:
   the client keeps working against the old server, so deploy order is free;
   AC5's differential run is executed from the workspace checkout, which is
   the copy that actually runs.
4. **Removing comment bodies could break a reader nobody enumerated.** The
   reader set in this repo is finite and named above, but a reader outside
   this repo could exist. Resolved: bodies are removed **last**, in its own
   commit, after the in-repo readers are migrated — and the removal is
   grep-verified across the repo for `latestProgressComment` /
   `latestDeliveryComment` consumers before that commit lands.
5. **Egress measurement is noisy.** Resolved by the existing method: closed
   24-hour windows, the same route and metric, the retained per-bucket series,
   and the ±band — never a point estimate, and never a window chosen at read
   time.
6. **The gate vocabulary is untouched.** Resolved: the same helpers
   (`_deliveryEvidence.ts`, `_workflowProjection.ts`) back both routes, so
   the verdict definition has one implementation. AC5 is a differential test
   over that single implementation, not a re-specification of the gates.

## Open questions

- Does the description carried by the compact route need truncation for very
  long descriptions? (Decision deferred to slice 1's measurement: the compact
  payload must stay ≥ 10x smaller, and a 10 KB description is not a thread.)
- Should the detail route also gain a per-task conditional read for human
  consumers? Out of scope for this task — the board path is unchanged by
  design (AC6).
