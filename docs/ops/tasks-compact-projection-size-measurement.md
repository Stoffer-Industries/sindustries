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
# the whole-board run, from the artefact alone:
#   --rank-mode head   rank every board row by full-detail size without
#                      pulling a body (HEAD /tasks/:id returns the same
#                      Content-Length as the GET body, so 387 tasks cost
#                      zero body bytes)
#   --discover 0       scan every row the board exposes
#   --top 12           measure the 12 busiest with the artefact, both routes
#   --compact-all      pull the compact route for every row, to place the
#                      board-wide floor
TASKS_API_BASE_URL=… ROWAN_TASKS_API_APPROVAL_TOKEN=… \
  python3 agents/skills/ops/tasks-api/scripts/measure-compact-projection-size.py \
    --rank-mode head --discover 0 --top 12 --compact-all --json --out report.json
```

`--rank-mode head` validates the ranking in-band: every task the artefact then
measures with GET must report the same byte count its HEAD probe announced, or
the run fails closed. A ranking that disagrees with the bodies it ranks is a
broken ranking, not a passing measurement.

The board-wide ratio in the JSON report is published only when the compact
measurements **cover the ranked set and none of them failed**. The numerator
sums every ranked row, so a denominator that silently drops the rows whose
compact fetch failed would overstate the ratio in exactly the run that failed.
When the coverage does not hold, the report carries `"boardWideRatio": null`
plus a `boardWideRatioOmittedReason` naming the gap. The report also states
where each side of the ratio came from (`boardWideRatioBasis`), because the two
sides are measured in different passes of one run — see "What the board-wide
figure is, and what it is not" below.

To measure a named set of tasks instead of ranking the board:

```bash
TASKS_API_BASE_URL=… ROWAN_TASKS_API_APPROVAL_TOKEN=… \
  python3 agents/skills/ops/tasks-api/scripts/measure-compact-projection-size.py \
    --task-id <id> --task-id <id> … --json --out report.json
```

The script measures, **for the same task id**, the transferred body bytes of
`GET /tasks/:id` and `GET /tasks/:id/workflow-projection`. No `Accept-Encoding` is
sent, so the measured bytes are identity-encoded and directly comparable with the
recorded baseline. "Busiest" is the measured full-detail size — the biggest detail
payload is the biggest comment thread, which is the traffic AC2 is about — so the
ranking is by measurement, not by a guess. Exit status is 0 only when every
measured task clears the ratio floor.

## Recorded run — 2026-12-20 00:27 Z (production, **whole board — 387 tasks**)

This is the run the AC's wording asks for: *every* task on the production board,
ranked by measured full-detail size, not a bounded window of the board list route.

### Method

1. **Rank, body-free.** For all **387** board rows, `HEAD /tasks/:id` returns the
   same `Content-Length` as the `GET` body — the server computes the same detail
   payload — so the whole board is ranked by measured full-detail size for
   **zero body bytes**. *Validated:* `feb028e2` measured by `HEAD` = **551 976 B**,
   and the artefact's own `GET` measurement = **551 976 B** — identical. (The
   earlier run's 546 957 B for the same task is the same number minus the 5 019 B
   audit comment posted since; the content grew, the method did not drift.)
2. **Measure, with the artefact.** The **12 busiest** tasks were measured by
   `measure-compact-projection-size.py` itself, both routes, same task id. Its
   numbers reproduced the `HEAD` ranking **exactly** for all 12, and it exited 0.
3. **Compact route for all 387.** The compact payload of every board task was
   pulled once (**1,832,136 B** total) to place the floor
   across the whole board.

### The 12 busiest tasks on the production board — measured by the artefact

| task | full detail B | compact B | ratio | ≥10x |
|---|---:|---:|---:|:--:|
| `f597a4a3-027e-4146-9276-2967a8e43b59` | 1,408,004 | 15,112 | **93.17x** | yes |
| `2850c5ac-252e-404a-863b-b83755b2f618` | 1,122,716 | 6,170 | **181.96x** | yes |
| `31233a0a-e0ab-49c7-92d2-58e78b01d72a` | 689,104 | 4,792 | **143.80x** | yes |
| `7f3ba2e1-9123-4f10-8ba3-90c63645f75d` | 604,934 | 7,606 | **79.53x** | yes |
| `7e70591b-fef0-4694-a3f5-f4e62d74f8d1` | 556,977 | 13,826 | **40.28x** | yes |
| `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c` | 551,976 | 10,043 | **54.96x** | yes |
| `bb09eaed-c15e-4770-be5d-8a245a62afc9` | 550,652 | 8,149 | **67.57x** | yes |
| `5cb4a8fe-6069-4b3c-b2ef-0b8dc61cdb3c` | 396,886 | 12,118 | **32.75x** | yes |
| `afe1056c-1d7f-4600-9791-95acabfb2781` | 362,906 | 7,412 | **48.96x** | yes |
| `d37681e1-2666-425b-bf1d-5edd4f4be7ce` | 342,447 | 5,253 | **65.19x** | yes |
| `e89db27f-6d78-418e-91c1-0759f8779d06` | 316,467 | 5,922 | **53.44x** | yes |
| `9b10c65a-0eb3-4ff2-92ca-d262e12c2e10` | 274,260 | 9,355 | **29.32x** | yes |

**Exit status 0 — all 12 clear the 10x floor.** Worst ratio in the set:
**29.32x**. Widening the set only widens the
margin: the **15** busiest clear at worst **22.43x**,
the **20** busiest at worst **17.39x**.

### Where the floor flips

| full detail ≥ | tasks | clear 10x | share |
|---:|---:|---:|---:|
| 100,000 B | 32 | 31 | 96.9% |
| 50,000 B | 61 | 43 | 70.5% |
| 20,000 B | 184 | 50 | 27.2% |

Board-wide, **50 of 387** tasks clear 10x individually, and the board as a whole
is **9.69x** (17,754,125 B full → 1,832,136 B compact). The floor holds
comfortably for the big tasks and fails for the mid/small ones, because a small
task's compact payload is dominated by its **non-comment** content (description +
approval payloads) rather than by comment traffic.

One task at or above 100 KB does not clear the floor:
`66054ab4-24e2-4cc6-9847-0faa4e94f041` — 101,683 B full,
11,943 B compact, **8.51x**.

### Reproduction check — 2026-12-20 06:35 Z (production, from the artefact)

The run recorded above was driven by a scratch script; the ranking mode it used
is now part of the artefact, so the same run is reproducible with the command in
"How to reproduce". That reproduction was taken on 2026-12-20 at 06:35 Z:

- **387 of 387** board rows ranked, **0 errors** — every row's HEAD probe
  returned a `Content-Length`, and every task the artefact then measured with
  GET reported the same byte count its HEAD probe announced;
- the **12 busiest** measured by the artefact itself: worst ratio **29.32x**,
  all 12 clearing the 10x floor, **exit status 0**;
- board-wide, **17,868,863 B** of full detail against **1,833,525 B** of
  compact payload — **9.75x**;
- against the 00:27 Z run above, 10 of the 12 busiest are byte-identical; the
  two that differ are the two whose own comment threads grew since then
  (`feb028e2` +84 515 B, `7f3ba2e1` +1 831 B), and `feb028e2` moved from 6th
  to 4th in the ranking — the ranking follows the measurement, as it must.

### What the board-wide figure is, and what it is not

The board-wide number quoted above — **17,868,863 B** full against **1,833,525 B**
compact, **9.75x** — is not one measurement of one instant. It is two passes of
one run:

- the **numerator** (17,868,863 B) is the sum of the `Content-Length` values the
  HEAD probes announced, captured in the **ranking pass**;
- the **denominator** (1,833,525 B) is the sum of the compact payloads fetched
  with GET, captured in a **later pass** of the same run.

The in-band HEAD↔GET validation covers only the **12 rows the artefact then
measured with GET**; for the other 375 rows the full-detail bytes are the
HEAD-announced proxy, never confirmed against a GET body. The error direction
is **conservative** — the numerator is captured first, so a row that grows
between the two passes is understated and the ratio comes out lower (the record
shows `feb028e2` +84 515 B between two runs) — so the figure does not overclaim
the floor. But it is a *ranking-and-total pair*, not a simultaneous measurement
of one instant, and it must not be quoted as one.

The script now states this in the report itself (`boardWideRatioBasis`) and
publishes the ratio only when the compact set covers the ranked set with no
failed compact measurement; otherwise it publishes `null` and the reason.

### Reproduction check — 2026-12-20 07:04 Z (after the review round)

The same one-command run, on the script as it now stands, with the review
round's three fixes in place:

- **387 of 387** board rows ranked, **0 errors**, **exit status 0**, stderr
  empty;
- the **12 busiest** measured by the artefact itself: worst ratio **29.32x**,
  all 12 clearing the 10x floor;
- board-wide, **17,872,812 B** of full detail against **1,833,525 B** of
  compact payload — **9.75x**;
- `compactCoverage` — 387 board rows, 387 ranked rows, 387 compact
  measurements, **0 compact errors**, coverage holds;
- `boardWideRatioBasis` — numerator **17,872,812 B** from the HEAD probes,
  denominator **1,833,525 B** from GET-measured compact bytes, **12** rows
  confirmed in-band, and the note that the two sides come from different
  passes of the run.

The numerator moved by **3 949 B** against the 06:35 Z run above, because the
comment threads that feed it grew (this pass's own comments are part of it).
The denominator is byte-identical — a task's compact payload is derived facts
and bounded comment excerpts, so it does not grow with the thread — which is
exactly why the board-wide figure is a ranking-and-total pair and not a single
instantaneous measurement.

### Why the earlier run disagreed, and why this one supersedes it

The earlier run (below) scanned the **first 30 rows** of the board list route and
reported the third-largest task *in that window* at 5.36x. On the whole board that
task (`564fbe70-ede4-4523-bff8-65873b93277e`) is **rank 36 of 387** — it is
not a "busiest" task at all. The earlier refutation of AC2 was an artefact of the
bounded window, not a property of the board: the board's genuinely busiest tasks
are several times larger than the window's, and they clear the floor by 17x–182x.

### Why the busiest tasks are the right target for AC7

The 20 busiest tasks carry **50.8%** of
the board's full-detail bytes (9,026,336 B of
17,754,125 B) and compact at **48.3x**;
the top 50 carry **66.7%**. So the
compact route removes **49.8%**
of the board's full-detail bytes by serving the tasks that dominate the fleet's
traffic.

## Recorded run — 2026-12-19 23:5x Z (production, bounded 30-row window — superseded)

The first recorded run scanned the first 30 rows of the board list route. Its
numbers are kept here for the audit trail; its conclusion is superseded by the
whole-board run above (the third task it reported at 5.36x is board rank
36, not a busiest task).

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

## Scope — what is claimed, and what is not

**Claimed:** for the busiest tasks on the production board, the compact response
is at least 10x smaller than the full detail. Measured on all 387 board tasks:
the 12 busiest clear at worst 29.32x, the 20 busiest at worst 17.39x, and the
artefact exits 0. The board-wide figure is quoted as a two-pass
ranking-and-total pair, with its provenance stated above — not as a single
simultaneous measurement of the whole board.

**Not claimed:** that *every* task on the board clears 10x. It does not — only
50 of 387 do, and one task at or above 100 KB sits at 8.51x.
If AC2 is read as "every task above some size threshold" rather than "the busiest
tasks", the box must come back down and the follow-up slice below is required.

**Follow-up slice (still worth doing, for the mid/size band and for fleet-wide
egress):** drop `description` from the compact route and slim the approval
payloads to derived facts — automation clients need the approval *state*, not the
certified prose. The slice is small and the existing `_workflowProjection.ts`
already derives its facts from the same rows.

**Follow-up on the artefact — done:** the whole-board ranking used a `HEAD` probe
(`Content-Length`, zero body bytes) rather than pulling 387 full bodies into an
open egress measurement window. That ranking mode is now folded into
`measure-compact-projection-size.py` (`--rank-mode head`, with a unit test), so
the whole-board run is reproducible from the artefact alone — see the
reproduction check below.

**Follow-up on the artefact — reviewed and tightened:** Quinn's review of the
`--rank-mode head` PR (2026-12-20 06:50 Z) found three things the first version
did not state: a board-wide ratio that could be published from a run whose
compact measurements did not cover the ranked set; a figure that mixed two
measurement instants without saying so; and a `get`-mode report that claimed
"ranked nothing" for a board it had just ranked and measured. All three are
fixed in the script, each with a unit test, and the record above states the
figure's provenance rather than presenting two passes as one measurement.
