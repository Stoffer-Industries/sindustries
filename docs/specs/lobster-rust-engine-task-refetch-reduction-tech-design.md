---
status: draft
task_id: ea61dc67-9c5f-49f8-b579-287546b86868
product_spec: null
shipped_pr: null
shipped_date: null
---

# Stop the Lobster's Rust engine re-fetching full task detail+comments — Tech Design

## Product spec link

- Product spec: **not required** — this is a `code` task (taskType: code). Its acceptance criteria in the task description ARE the specification.
- Task API detail: `http://localhost:4001/api/v1/tasks/ea61dc67-9c5f-49f8-b579-287546b86868`
- Predecessors: `61a4a22b` (Postgres-side bulk join, PR #1300) and `0e7a467f` (Python queue default). `0e7a467f`'s design explicitly scoped the Rust client OUT — this task is that scoped-out half.

## Task and repository

- Task ID: `ea61dc67-9c5f-49f8-b579-287546b86868`
- Task title: `💻 Stop Lobster's Rust engine re-fetching full task detail+comments on every workflow-stage check`
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-ea61dc67-lobster-rust-refetch-reduction`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-ea61dc67-lobster-rust-refetch-reduction`
- Crate: `agents/workflows/feature-task` (Rust). PRs touching this crate must satisfy that crate's quality gates (`agents/workflows/feature-task/WORKFLOW.md`).

## `.openclaw` boundary

None. The change is inside `agents/workflows/feature-task` in this repo. The engine's HTTP behaviour changes (fewer, cheaper reads) but no agent-runtime configuration, skill or cron file changes. If the reduced read pattern requires a change to how a skill calls the API, that is a separate task.

## Implementation plan (file / module scope)

1. **Audit every `api_get_task` call site (AC1).** `agents/workflows/feature-task/src/api_client.rs::api_get_task` calls `GET /tasks/:id` — the raw detail route, full comment thread, no ETag. It is called from 14+ sites across the workflow modules (`post_merge.rs` ×2, `verify_delivery.rs`, `spec_check_ready.rs`, the stage modules). For EACH call site, record one of:
   - **(a) genuinely redundant** — the caller already holds the fresh resource from a prior response and re-fetches only to refresh it;
   - **(b) needs only status/gate/approval facts** — comment prose is irrelevant to the decision;
   - **(c) genuinely reads comment bodies or markers** — the full resource is required.
   The classification table goes into `docs/systems/tasks.md`, mirroring `0e7a467f`'s audit table, and into the PR body.
2. **Class (a) call sites: reuse the held resource (AC2).** No new API surface — the call sites simply stop re-fetching. This is the cheapest and most durable cut, and it comes first.
3. **Class (b)/(c) call sites: conditional reads (AC3).** `api_get_task` gains `If-None-Match`/`ETag` support using the task's existing per-task revision — the same mechanism the Python projection client already uses (task `a610bbf9`) — so an unchanged task answers `304` instead of a full comment payload. The ETag is stored and sent by the Rust client; the server side is already conditional-read capable, so no server contract change is required by this task.
4. **Class (b) call sites may additionally use the compact projection** (`workflow-projection` route) if the audit shows the stage only needs derived facts; that is a follow-up decision recorded in the audit table, not a silent change.
5. **Keep the `Task` resource contract intact.** The Rust client keeps parsing the same `Task` shape; only the transport becomes cheaper.

## Ownership boundary check

- Natural source of truth: **workflow/cron/skill boundary** — the engine's read strategy belongs to the engine (`agents/workflows/feature-task`), and the ETag/revision fact belongs to the API (which already owns it).
- No data-ownership move: no table, column or migration changes. No persisted flag is added to the task.
- No cross-service API CONTRACT change: the server keeps the same routes and the same `Task` shape; the client simply asks conditionally. If the audit proves the compact projection cannot serve a class-(b) site, that becomes a server-side task, not a silent client change.
- Durable vs interim: the alternative "interim" — a small in-process cache keyed by task id — would be a second source of truth for task state across processes and would hide staleness. Conditional reads against the server's own revision are the durable answer and are about as cheap to implement as a cache.

## Data model / API contract changes

- Data model: NONE.
- API contract: NONE required by this task. The client adds conditional-request behaviour to an existing route. If the audit shows a class-(b) site that needs the compact projection, the projection route already exists (`workflow-projection`), and no new route is introduced.

## Workflow, cron and skill changes

- The Lobster's own stage behaviour is unchanged: same inputs, same transitions, same verdicts. This changes transport efficiency, not workflow semantics (AC4).
- No cron or skill change.

## Test plan — AC-by-AC verification matrix

| AC | Verification | Layer |
|---|---|---|
| AC1 (every call site audited and classified) | The audit table in `docs/systems/tasks.md` and in the PR body lists EVERY `api_get_task` call site with its class (a/b/c) and the file:line; a test or lint greps the call sites and fails if the table and the code disagree. | docs + unit |
| AC2 (class (a) call sites reuse the held resource) | Existing feature-task unit/integration tests pass unmodified in their assertions; a new test asserts that a class-(a) call path issues NO additional `GET /tasks/:id` (request counter / mock). | unit + integration |
| AC3 (conditional `If-None-Match`/`ETag` reads) | The Rust client sends the stored ETag on a re-check and treats `304` as "unchanged"; a test asserts the request carries the header and that a `304` response does not trigger a full body parse. | unit |
| AC4 (existing tests pass unmodified) | `cargo test` in `agents/workflows/feature-task` passes with the same inputs and the same expected task state; the crate's local quality gates pass. | integration |
| AC5 (measured on production) | `pg_stat_statements` on production after deploy, over an equivalent window of normal Lobster activity, against the Dec-27 baseline (queryid for the raw detail-route comment query, 3,207 calls / 230,380 rows): before/after timestamps and window LENGTH recorded so the comparison is not blind to traffic volume. | production measurement |

## Open questions and risks

- **Open:** how many of the 14+ call sites fall in each class, and whether any class-(b) site needs the compact projection. The audit (AC1) answers this and the table is the deliverable — the design does not pre-decide it.
- **Risk:** a call site reads comment bodies only in a rare branch (e.g. an error path) and is misclassified as (b). Mitigation: the audit records the exact read, not just the caller's apparent need, and class (c) is the default for any site that touches comment text.
- **Risk:** the Rust client caches an ETag across a long-running sweep and a stale `304` is accepted. Mitigation: the ETag is per-task-revision and stored with the resource it belongs to, and the client re-fetches unconditionally when it has no stored ETag.
- **Risk:** the crate's Rust quality gates fail. Mitigation: the gates are run locally before the PR is opened, as `agents/workflows/feature-task/WORKFLOW.md` requires.
