---
status: draft
task_id: 0e7a467f-4b04-4a8c-a2d2-ea26f4aa1968
product_spec: n/a (code task; task description is the source of truth)
shipped_pr: null
shipped_date: null
---

# Default task-queue hydration to the compact workflow projection

## Product intent

Fleet heartbeat queues should use the API's compact, ETag-cached workflow
projection without requiring every agent or scheduler to remember an opt-in
environment variable. Production measurements attribute roughly 4.7 GB/month
of projected egress to the raw detail path's full comment-thread hydration.
The compact route already ships the fields and derived facts used by
`agent_task_queue.py`; the rollout default, not the API contract, is the gap.

## Delivery coordinates

- Repository: `Stoffer-Industries/sindustries`
- Task: `0e7a467f-4b04-4a8c-a2d2-ea26f4aa1968`
- Branch: `task-0e7a467f-queue-projection-default`
- Worktree: `/Volumes/WD1/worktrees/quinn/task-0e7a467f-queue-projection-default`
- Product spec: none; the task description owns the requirements and measured
  baseline.

## Ownership boundary

This is a workflow/skill boundary. Tasks API owns both the full task resource
and `GET /tasks/:id/workflow-projection`; the shared Python client owns
authentication and conditional projection caching; `agent_task_queue.py` owns
which contract it hydrates for queue classification. No database schema, API
route, UI state, or shared-package contract changes.

The durable shape is to make the compact contract the normal queue path and
retain a narrow explicit opt-out. Editing every heartbeat definition would
duplicate rollout metadata and leave new lanes vulnerable to the same silent
regression.

## Design

### Queue default

Change `_projection_enabled()` so an unset `TASKS_QUEUE_PROJECTION` means
enabled. `TASKS_QUEUE_PROJECTION=0` is the explicit opt-out; `1` remains
accepted for compatibility. `_task_detail()` continues to memoize at most one
hydration per task per pass, and projection failures remain fail-closed as an
omitted task rather than retrying through the expensive detail route.

Update the adjacent docstring and the Tasks API skill to record why an
opt-in, default-off rollout is unsafe for a fleet default: shipping a cheap
path does not reduce traffic when real callers never set its flag.

### Raw-detail caller audit

The default flip applies only to `agent_task_queue.py`; it must not silently
change the generic `get_task()` contract. Audit every Python caller found by
repository search and record its disposition:

- `agent_task_queue.py`: move by default to `get_workflow_projection()`; the
  projection was built and parity-tested for this classifier.
- `pending_tech_design_approvals.py`: already projection-first, with a legacy
  detail fallback only when an older server omits the `techDesignRef` key.
- `list_spec_requests.py`: needs only task liveness fields. Move it to the
  projection helper if its archived/not-found behavior can be preserved by a
  focused test; otherwise document the precise compatibility reason.
- `check_off_quinn_acs.py`: needs `description`, which the projection carries.
  Move it to the projection helper through the content-workflow import layer
  if focused tests preserve behavior.
- `load_task.py` and the content-workflow `common.py` refresh path: keep raw
  detail because `parse_lobster_state()` reads full comment bodies and the
  workflow writes and re-reads those comments.
- `tasks_api_client.py` CLI summary: keep raw detail because
  `_blocking_comment()` renders comment prose. Mutation helpers and the `get`
  CLI retain the resource contract rather than returning a strict subset.
- Fixture/forensic scripts may keep raw detail when their purpose is to
  compare the full resource or comment-derived truth; document them in the
  shipped audit note rather than changing their semantics.

Do not change Rust feature-task callers in this task. They use their own API
client and full `Task` resource contract, not the Python helper named in the
egress investigation.

## API and data contract

No server or database change. The queue continues to consume the existing
workflow projection and its ETag/304 cache through
`tasks_api_client.get_workflow_projection()`. The generic `get_task()` API is
not redefined.

## Workflow, cron, skill, and OpenClaw boundary

- No heartbeat or cron definition needs an environment-variable edit.
- Existing lanes automatically receive the compact default on their next run
  after the repository change reaches the canonical checkout.
- An emergency lane-specific rollback can set `TASKS_QUEUE_PROJECTION=0`.
- `.openclaw` configuration is outside this repository and requires no change.
- AC4 is a post-deploy observation: compare the production
  `pg_stat_statements` delta for the raw comment-loading/detail query across a
  normal 24-hour heartbeat window. Code delivery can prepare the measurement,
  but the task must not claim AC4 before that window is observed.

## Implementation plan

1. Invert and document `_projection_enabled()` in
   `agents/skills/ops/tasks-api/scripts/agent_task_queue.py`.
2. Extend queue tests for unset/default-on, explicit `0` opt-out, compatible
   explicit `1`, and route selection without a live API.
3. Complete the repository-wide Python `get_task()` audit. Move callers only
   where the projection contains every field they use and focused tests cover
   the change; record justified full-detail consumers in the durable Tasks
   system documentation.
4. Update `agents/skills/ops/tasks-api/SKILL.md` and `docs/systems/tasks.md`
   with the default, opt-out, caller audit, and failure-mode warning.
5. Run queue, shared-client, pending-design, content-workflow, and projection
   parity tests, then validate the post-deploy production measurement.

## Verification matrix

| AC | Verification |
|---|---|
| AC1 | Unit tests clear the env and assert projection hydration; set `0` and assert raw detail; set `1` and assert projection compatibility. |
| AC2 | Repository search enumerates every Python `get_task()` caller; focused tests cover migrated callers; `docs/systems/tasks.md` records each retained full-detail reason. |
| AC3 | Re-run the existing queue projection parity suite and shared projection-client 200/304 tests. No browser E2E is applicable because this is a headless workflow contract. |
| AC4 | After deploy, capture a 24-hour `pg_stat_statements` delta under normal fleet traffic and compare raw detail/comment-query calls and rows with the recorded baseline. |
| AC5 | Assert the code/skill text describes default-on behavior and the default-off rollout trap; inspect the shipped docs diff. |

## Risks and failure behavior

- A missing projection fact could change classification fleet-wide. Existing
  parity tests and the explicit `0` rollback bound this risk.
- Falling back automatically to raw detail on projection failure would hide an
  outage and restore the egress spike. Preserve the current fail-closed
  omission behavior.
- Migrating a comment-reading caller would blind it. Caller migration is
  field-by-field and tests must prove the projection contains the required
  facts; otherwise it stays on detail with a documented reason.
- AC4 depends on deployment timing and normal heartbeat traffic. Record exact
  timestamps and query identity so unrelated traffic changes are not credited.

## Decision requested from Quinn

Approve default-on projection hydration with `TASKS_QUEUE_PROJECTION=0` as the
explicit rollback, while leaving generic full-resource reads unchanged unless
the caller audit proves the compact contract is sufficient.
