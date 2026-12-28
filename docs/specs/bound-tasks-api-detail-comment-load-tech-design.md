---
status: draft
task_id: fc9f1611-efc1-4e66-ae4c-b2a1f8befa4d
product_spec: null
shipped_pr: null
shipped_date: null
---

# Bound the Tasks API detail-route comment load — Tech Design

## Product spec link

- Product spec: **not required** — this is a `code` task (taskType: code). Its acceptance criteria in the task description ARE the specification.
- Task API detail: `http://localhost:4001/api/v1/tasks/fc9f1611-efc1-4e66-ae4c-b2a1f8befa4d`
- Predecessor measurement: task `61a4a22b` (the Postgres-side bulk list-route join, PR #1300) removed the BULK comment-body join; this task scopes the SECOND, still-live comment-body source — the DETAIL route.

## Task and repository

- Task ID: `fc9f1611-efc1-4e66-ae4c-b2a1f8befa4d`
- Task title: `💻 The Tasks API detail route still ships every comment body on every read — bound the per-task comment load`
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-fc9f1611-bound-detail-comment-load`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-fc9f1611-bound-detail-comment-load`
- Predecessor branch/PR (already merged): `61a4a22b` / PR #1300 (`ee44fc0a`)

## `.openclaw` boundary

None. The change is inside `services/tasks-api` in this repo. No `~/.openclaw` file changes, no agent-runtime behaviour change, no new credential. If the bounded shape forces a change to how a skill or a heartbeat reads a task, that is a FOLLOW-UP task — this PR does not touch `~/.openclaw`.

## Implementation plan (file / module scope)

1. **Inventory the consumers (AC2, before any code).** Enumerate every client of `GET /tasks/:id` and of the detail route's `comments` relation:
   - the board UI (`apps/tasks`, any task drawer/detail component),
   - every agent that opens a task through the Tasks API client (`agents/skills/ops/tasks-api/tasks_api_client.py`, the analytics scripts under `agents/skills/ops/tasks-analytics/scripts/`),
   - the Lobster's own direct reads — `agents/workflows/feature-task/src/api_client.rs::api_get_task` (14+ call sites; see task `ea61dc67`, which is the CLIENT-side counterpart of this SERVER-side task and must not be conflated with it).
   Record the list in the PR body so the "no client loses access" claim is checkable rather than asserted.
2. **Choose the bounded shape (the durable answer, not a shim).** The detail route's contract currently embeds an unbounded comment collection. Two shapes are admissible:
   - (a) **pagination on the embedded relation** — `comments` becomes a bounded, ordered page with a cursor and an explicit total; and/or
   - (b) **a separate opt-in endpoint for the full thread** — `GET /tasks/:id/comments` — with the detail route returning only a bounded tail (or no bodies at all).
   Prefer (b) as the durable boundary — it makes "give me the whole thread" an explicit, auditable request instead of an implicit property of "read a task" — with (a) as the fallback when a single embedded page cannot satisfy the clients inventoried in step 1. The decision and its reason go in the PR body.
3. **Implement the shape** in `services/tasks-api/src/routes/tasks.ts` (the detail route's `include: { comments: { orderBy: [...] } }` at `tasks.ts:639`), plus the serializer/derived-view helper that emits the `comments` relation on task detail. No raw comment body is stored in any new place.
4. **Keep the derivation single-sourced.** The marker vocabulary and the delivery-evidence predicate stay owned by the Postgres function `tasks_api.delivery_evidence_blocks_qa(uuid)` (see task `c978b91c`); this change touches neither that function nor its vocabulary.
5. **Record the shape change** in `docs/systems/tasks.md` (the detail-route contract section) and in the API contract doc the PR names.

## Ownership boundary check

- Natural source of truth: **API-owned contract** — the shape of the task-detail response is owned by `services/tasks-api` and by no other component.
- Direct consumers: board UI, agent task clients, the Lobster's Rust client. None of them may own the response shape.
- No database-table, migration or persisted-flag change: the change is to a READ projection only. The persisted `TaskComment` rows are untouched.
- Durable vs interim: an interim shim (e.g. "cap the embedded list at N and hope nobody needs more") would leave a second source of truth for "the full thread" and would break the clients inventoried in step 1. The durable boundary (an explicit full-thread endpoint, or a paginated relation with a total) is about as much work as the shim, so it is built now.

## Data model / API contract changes

- API contract change: YES — this is the point of the task. The detail route's `comments` field becomes bounded. The exact new shape (page size, cursor, total, and whether bodies are omitted from the default page) is stated in the PR body and in `docs/systems/tasks.md` before implementation starts.
- Data model: NO new table, column, index or migration.
- Backwards compatibility: every client inventoried in step 1 keeps access to the full thread — either by pagination or by the opt-in endpoint.

## Workflow, cron and skill changes

- No workflow or cron change.
- No skill change is required for the API shape itself. If an agent-side helper (`tasks_api_client.py get`) needs a flag to request the full thread, that is a client-side change in this repo and is part of this PR.

## Test plan — AC-by-AC verification matrix

| AC | Verification | Layer |
|---|---|---|
| AC1 (bounded, sufficient set; shape recorded) | Route-level tests: a task with N comments returns a bounded page with a cursor/total, and the response never carries an unbounded body array; the new shape is asserted in `docs/systems/tasks.md` and the API contract by the PR's file list. | integration (route) + docs |
| AC2 (no client loses access) | The consumer inventory from step 1 is in the PR body; each inventoried consumer is exercised against the new shape — board UI task drawer, `tasks_api_client.py get` (default and full-thread forms), and the analytics scripts — and each keeps a working path to the full thread. | integration + manual UI check |
| AC3 (measured, not asserted) | `pg_stat_statements` before/after on production, using the SAME helper `/Volumes/WD1/tmp/rowan/psq.sh` and the SAME three-part filter (`TaskComment` + `"body"` + `::text LIKE`) with a controlled contrast, as `61a4a22b` AC5 did. The PR body records queryid, calls/rows before and after, window boundaries and window length. | production measurement |
| AC4 (tech design approved before implementation) | This document, committed on the implementation branch and posted as `[tech-design] <blob URL>`; Quinn's structured `tech_design` approval recorded on the task before implementation starts. | gate |

## Open questions and risks

- **Open:** the exact page size / cursor shape and whether the default detail response carries bodies at all. Resolved in the PR body before implementation, with the client inventory as the constraint.
- **Risk:** a client outside this repo (or a human using the API directly) depends on the unbounded thread. Mitigation: the inventory in step 1 plus the opt-in endpoint, and the API contract is changed in the same PR.
- **Risk:** the change is measured on production, so the measurement window is traffic-dependent. Mitigation: the same window discipline and controlled contrast as `61a4a22b` AC5.
- **Risk:** the Lobster's Rust client reads the full thread in places (task `ea61dc67` classifies those call sites). Mitigation: that task owns the client-side change; this task only bounds the server's response, and the two PRs are sequenced so the client follows the server contract.
