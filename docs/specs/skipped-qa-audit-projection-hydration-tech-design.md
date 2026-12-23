---
status: approved
task_id: 0123550d-abe7-45c0-aa4c-1f75fd15e5bf
product_spec: n/a (code task; the task description is the source of truth)
owner: Rowan
reviewer: Quinn
---

# Restore skipped-QA audit truth from compact workflow projections

## Problem

`identify_skipped_qa_tasks.py` discovers `acceptance` and `done` tasks through
the bounded task-list summary. Since commit `e8646d37`, that summary
deliberately omits approvals. The script still classifies the summary rows as
if they contained approvals, so every QA-required candidate looks unapproved,
`skipped_gate` is unreachable, and already approved tasks receive a false
recommendation to grant QA again.

The list contract must stay compact. Restoring approvals to every board row
would widen the hot collection response to repair one low-frequency audit.

## Source of truth

The API-owned `GET /tasks/:id/workflow-projection` contract is the natural
source of truth. It already returns bounded approval rows, including `type`,
`state`, and `revokedAt`, without comment bodies. The shared
`tasks_api_client.get_workflow_projection()` path owns authentication,
conditional ETag reads, cache isolation, and fail-closed cache behavior.

The list summary remains the source for candidate discovery only.

## Design

1. Read the compact list pages for `acceptance,done`, exactly as today.
2. Use the task-type policy endpoint to discard task types that do not require
   `qa_agent` before any per-task hydration.
3. For each remaining candidate, call
   `get_workflow_projection(task_id, base_url=base_url)`. Classify the returned
   projection, not the list row.
4. Preserve the list summary's identifying fields when the projection omits a
   display field, but never merge list data over projection approval state.
5. Keep the audit read-only. No approval, status, attention-owner, or task
   mutation is added.

The first run performs one bounded projection read per QA-required candidate.
Later runs send `If-None-Match`; unchanged candidates replay only after a
server-confirmed `304`. The cache is a performance optimization, never an
offline fallback.

## Classification contract

- Active `qa_agent` row with `state=approved` and no `revokedAt`: omit from the
  report.
- A `qa_agent` row that is pending, rejected, or revoked: `skipped_gate`.
- No `qa_agent` row: `no_gate_row`.

This keeps the existing repair split: a materialized-but-ungranted row is the
transition defect's signature; an absent row is pre-gate history.

## Failure behavior

- A list, policy, or projection read failure aborts the audit non-zero. The
  script must not publish a partial population as truth.
- A projection missing a task ID or returning a non-object is an error, not an
  implicit `no_gate_row`.
- A `304` without a cached projection remains a shared-client protocol error.
- Pagination and policy caching remain unchanged.

## Testing and verification

- Unit tests cover approved, pending, revoked, and absent QA rows after
  projection hydration.
- A test proves only QA-required candidates are hydrated.
- A test proves candidate identity fields survive while projection approvals
  control the verdict.
- Shared-client tests continue to own 200/304 projection-cache behavior; the
  audit test verifies it calls that shared helper rather than implementing a
  second cache.
- Re-run the live audit and reconcile the output against detail-hydrated truth:
  the three known approved live tasks must disappear, revoked and absent rows
  must remain distinguishable, and `affected` must no longer be structurally
  zero.

## Alternatives rejected

- **Add approvals to the list summary.** Rejected because it widens the board
  payload and weakens the egress reduction for every list reader.
- **Hydrate full task detail.** Rejected because comment bodies are unrelated
  to this audit and were the measured egress driver.
- **Duplicate HTTP/cache logic in the script.** Rejected because the shared
  projection client already owns conditional reads and cache isolation.

## AC mapping

- **AC1:** approved projection row is excluded and never receives a re-grant
  recommendation.
- **AC2:** projection rows distinguish revoked/ungranted from absent.
- **AC3:** list response and mapper are unchanged; only the audit client changes.
- **AC4:** unit coverage plus a live, reconciled audit run and shared ETag-cache
  reuse evidence.

## Decision requested from Quinn

Approve the two-stage read: compact list discovery followed by shared,
ETag-cached workflow-projection hydration only for QA-required candidates.
Implementation will not begin before structured `tech_design` approval.
