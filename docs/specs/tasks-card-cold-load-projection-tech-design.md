---
status: shipped
task_id: c09cd59f-dea4-4807-891a-7d1918b5a004
product_spec: n/a (regression task; task description is the product contract)
shipped_pr: 1225
shipped_date: 2026-12-14
---

# Restore cold-loaded task-card projection — tech design amendment

## Delivery metadata

- Task: `c09cd59f-dea4-4807-891a-7d1918b5a004`
- Parent design amended: `docs/specs/tasks-neon-egress-reduction-tech-design.md`
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-c09cd59f-card-projection`
- Product intent: a card must not change blocked styling or ownership avatars merely because it was opened, while list reads remain bounded and conditionally cached.
- Status: **shipped** — PR #1225 (merged 2026-12-14T00:28:16Z). The parent design is `docs/specs/tasks-neon-egress-reduction-tech-design.md` (PR #1179, merged 2026-12-11T11:07:08Z).

## Ownership boundary and source of truth

The natural source of truth is database-backed Tasks domain data owned by `services/tasks-api`. The API therefore owns one compact card projection; the React app renders it and may merge detail-only editor fields after a card opens. A UI-local reconstruction would duplicate workflow policy and could not make `304` validation safe. A durable API projection plus database revision triggers is about as small as a client shim and avoids another migration.

No `.openclaw`, workflow, cron, skill, or cross-repository changes are required.

## Contract and implementation

Extend the bounded list row with only the values a collapsed card renders:

- `dependencyBlocked: boolean`, derived from dependency target statuses;
- `attentionOwners: string[]`, ordered by relation position, without notes/audit rows;
- `workflowGates`, the current mapper-derived gate rows, using compact approval fields and only delivery-evidence marker comments.

Descriptions, full comments, approval histories, dependency identities/titles, and attention-owner audit rows remain detail-only. `TASK_SUMMARY_SELECT` selects the minimum relation columns and reuses `mapTask` gate derivation, so summary/detail card semantics have one implementation.

The existing `TaskListRevision` remains the conditional-read validator. Add statement-level triggers for `TaskApproval`, `TaskAttentionOwner`, `TaskDependency`, and `TaskComment`; dependency target completion already invalidates through the `Task` trigger. Comment writes conservatively over-invalidate because only marker comments affect gates, but this avoids duplicating marker parsing in SQL. The ETag contract advances to `tasks-summary-v2` and includes the resolved required-approvals policy hash, so deploy-time shape changes and config-only gate-owner changes cannot reuse an older validator.

Client summary fields spread over cached detail fields, replacing stale hydrated card values while retaining editor-only data. If a detail request overlaps a newer list request, the detail response preserves the current summary-owned fields; this prevents a slower pre-change detail response from restoring stale blocked/owner/gate state.

## File scope

- API projection/revision: `services/tasks-api/src/routes/tasks/_summary.ts`, `services/tasks-api/src/routes/tasks/_etag.ts`, `services/tasks-api/src/routes/tasks.ts`, new Prisma migration.
- Client contract/cache tests: `apps/tasks/src/tasksApi.ts`, `apps/tasks/src/useTasks.test.js`.
- Browser/component regressions: `apps/tasks/test/e2e/card-projection-cold-load.spec.js` and existing avatar tests.
- Durable docs: `apps/tasks/SPEC.md`, `docs/systems/tasks.md`.

No stored task data or write API contract changes.

## Acceptance-criterion verification matrix

| AC | Verification |
|---|---|
| AC1 | API contract test proves the compact fields; component tests prove role layers; Playwright fresh-load test compares blocked styling and all role avatars before and after detail hydration. |
| AC2 | Real-DB integration tests prove approval, attention-owner, dependency-link and dependency-completion invalidation; hook and Playwright tests prove a normal refresh overwrites hydrated relation values. |
| AC3 | Summary contract asserts an exact key set and absent descriptions/comments/full relation histories; existing ETag/304, 30-second polling and representative payload-size browser tests remain green. |
| AC4 | Focused unit/API tests plus `card-projection-cold-load.spec.js` run against the built Tasks app. Browser evidence covers fresh load and relation-only refresh. |

## Risks and rollback

Relation reads make a changed-list query larger than the scalar-only summary, but remain bounded by small owner/approval/dependency rows and marker-only comments; unchanged reads still stop at the singleton revision row. Comment writes may cause an unnecessary list miss. Rollback requires reverting the route/client together; the additive triggers may safely remain temporarily because over-invalidation cannot serve stale data.

Open questions: none. The task explicitly requires preserving card behavior without restoring full-task polling.
