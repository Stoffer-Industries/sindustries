# AC2 — compact task response vs full task detail (production measurement)

Task `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c` — *Compact task reads for automation
clients (agent-driven Neon egress)*. AC2:

> For the busiest tasks on the production board, the compact task response is at
> least 10x smaller than the full task detail (measured 2026-12-16 on production:
> 85 186 bytes full detail, 3 136 bytes compact for the same task).

The approved tech design's verification matrix names this artefact: *"a repeatable
measurement script in `agents/skills/ops/tasks-api/scripts/` and its recorded
output"* (`docs/specs/agent-compact-task-reads-tech-design.md`). The script is
`agents/skills/ops/tasks-api/scripts/measure-compact-projection-size.py`; this file
is its recorded output.

## How to reproduce

```bash
# the three busiest tasks inside a bounded 30-row scan of the board list route
TASKS_API_BASE_URL=… ROWAN_TASKS_API_APPROVAL_TOKEN=… \
  python3 agents/skills/ops/tasks-api/scripts/measure-compact-projection-size.py \
    --discover 30 --top 3 --json --out report.json
```

The script measures, **for the same task id**, the transferred body bytes of
`GET /tasks/:id` and `GET /tasks/:id/workflow-projection`. No `Accept-Encoding` is
sent, so the measured bytes are identity-encoded and directly comparable with the
recorded baseline. "Busiest" is the measured full-detail size — the biggest detail
payload is the biggest comment thread, which is the traffic AC2 is about — so the
ranking is by measurement, not by a guess. Exit status is 0 only when every
measured task clears the ratio floor.

## Recorded run — 2026-12-19 23:5x Z (production)

Scan window: the first **30** rows of the board list route (priority order) — a
**bounded window, not the whole board**. Within that window the three largest
measured detail payloads are the three reported below.

| task | full detail B | compact B | ratio | ≥ 10x floor | holds the 27.16x baseline |
|---|---:|---:|---:|---|---|
| `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c` (this task) | 546 957 | 10 043 | **54.46x** | yes | yes |
| `e1fb80f5-01cd-4cd4-9abc-348e5493a02c` | 119 541 | 11 737 | **10.19x** | yes | no |
| `564fbe70-ede4-4523-bff8-65873b93277e` | 86 377 | 16 110 | **5.36x** | **no** | no |

Baseline (2026-12-16, the same task): 85 186 B full / 3 136 B compact = **27.16x**.
No candidate failed to measure; 0 errors.

## What this measurement shows

**The 10x floor does not hold for every busy task.** The third-largest measured
task is at **5.36x**, below the AC's floor, so AC2's generalisation to "the busiest
tasks" is **not demonstrated** and AC2 is **not ticked** here.

The reason is visible in the compact payload itself. For `564fbe70` the 16 110-byte
compact response breaks down as:

| compact field | bytes | note |
|---|---:|---|
| `approvals` | 8 240 | 3 approval objects, each carrying its certified AC text and approver notes |
| `description` | 6 616 | the task description verbatim, AC checklist included |
| `latestDeliveryComment` + `latestProgressComment` | 644 | the derived comment facts |
| everything else | ~610 | title, stage, owner, gates, dependency, design refs |

So the ratio is bounded by the task's **non-comment** content, not by its comment
traffic: dropping comment prose (the AC1 win) cannot reach 10x for a task whose
description and approval payloads alone are 14.9 KB. The busiest task measured
(546 957 B of comments) reaches 54.46x precisely because its non-comment content
is small.

## Open decision — this is a scope question, not a measurement question

Two ways to make AC2's claim true, and the task's owner (Tom) and reviewer
(Quinn) own the choice:

1. **Narrow AC2** to the single busiest task, which is the reading the recorded
   baseline (one task, 27.16x) supports, and keep the 10x floor as the contract for
   that task; or
2. **One more slice on the compact route** — drop `description` and slim the
   approval payloads to derived facts (automation clients need the approval
   *state*, not the certified prose) — after which the floor holds for every busy
   task measured.

Option 2 is the one that generalises; the slice is small and the existing
`_workflowProjection.ts` already derives its facts from the same rows.

A claim about "the busiest tasks on the production board" also needs a **whole-board**
scan rather than a bounded 30-row window; the script supports that
(`--discover 300`), but it was not run in this pass.
