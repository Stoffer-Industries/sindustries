---
name: tasks-analytics
description: "Endpoint guide + scripts for reading the feature-task analytics event stream (task f170e344): weekly rollups, terminal-task lookback, and per-task gate-failure tallies."
---

# Tasks Analytics

Thin data-plumbing layer over `/api/v1/feature-task-analytics/*` and the tasks list
endpoints. Consumers (like `factory-retro`) should call these scripts instead of
re-implementing the curl/parse logic inline.

All scripts read `TASKS_API_BASE_URL` from the environment (same convention as
`agents/skills/ops/tasks-api/tasks_api_client.py`) and print JSON to stdout — pipe to `jq`
for extraction.

## Which script for what

| Need | Script | Backing endpoint |
|---|---|---|
| Headline weekly numbers (terminal count, gate-failure rate, quality/capacity split, PR cycle time, evidence mix) | `scripts/weekly_summary.py` | `GET /feature-task-analytics/weekly?weeks=N` |
| List of tasks that reached `done`/`accepted` in the last N days (titles, for reports) | `scripts/get_terminal_tasks.py` | `GET /tasks?status=done`, `GET /tasks?status=accepted` |
| Per-gate / per-cause / per-message breakdown of `gate_failure` events, for "top N suggestions" style reports | `scripts/tally_events.py` | `GET /feature-task-analytics/tasks/:taskId/events` (cursor-paged loop) |
| Count the dead-on-arrival class (code tasks the lobster will not orchestrate because the filing path never posted a `[tech-design]` marker) over the WHOLE live population, with task ids | `scripts/dead_on_arrival_class.py` | `GET /tasks?limit=2000` + `GET /tasks/:id` |

## Usage

```bash
set -a; [ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"; set +a
export TASKS_API_BASE_URL="${TASKS_API_BASE_URL:-http://localhost:4001/api/v1}"

python3 agents/skills/ops/tasks-analytics/scripts/weekly_summary.py --weeks 2 | jq '.data[0]'
python3 agents/skills/ops/tasks-analytics/scripts/get_terminal_tasks.py --days 7 | jq 'length'
python3 agents/skills/ops/tasks-analytics/scripts/tally_events.py --days 7 | jq '.byMessage'
```

## When the global aggregation endpoint supersedes `tally_events.py`

`tally_events.py` does a **per-task** loop over `GET
/feature-task-analytics/tasks/:taskId/events` — it fetches the in-window candidate task set
(active `feature`-type tasks in `doing`/`ready`/`acceptance`, plus this week's terminal
tasks) and tallies gate-failure events client-side. This does not scale past a modest
in-window task count.

Task **6a5783a7** ("Log gate-failure analytics for post-merge") is building a global
aggregation endpoint — a Postgres rollup fed by the same `gate_failure` events, queryable
directly without the per-task loop. **Once that endpoint ships and is documented here, prefer
it for gate-failure breakdowns and reserve `tally_events.py` for targeted/ad-hoc per-task
digging.** Until then, `tally_events.py` is the only path to a gate-failure breakdown by
gate/cause/message.

`weekly_summary.py` already comes from an aggregate endpoint (`/weekly`) — it is not affected
by this supersession note; use it for headline numbers regardless.

## Script details

### `scripts/weekly_summary.py`

```
python3 weekly_summary.py [--weeks N]
```
Default `--weeks 2` (current + prior bucket, for trend comparison). Prints the raw
`/feature-task-analytics/weekly` response — a `{"data": [...]}` envelope, most recent bucket
first.

### `scripts/get_terminal_tasks.py`

```
python3 get_terminal_tasks.py [--days N] [--status done --status accepted]
```
Default `--days 7`, default statuses `done` + `accepted`. Filters by `completedAt` against
the cutoff. Some deployments don't support every status filter (e.g. `accepted`) — a failed
status fetch is skipped, not fatal, so partial results are still returned. Prints a JSON
array of task objects.

### `scripts/tally_events.py`

```
python3 tally_events.py [--days N]
```
Default `--days 7`. Builds the in-window candidate task set, fetches each task's analytics
events, and tallies `gate_failure` events by `gate`, `cause`, and `message` (verbatim message
text — grouping/bucketing into known patterns is a report-authoring concern, not this
script's job). The per-task endpoint is bounded, so the script follows
`pagination.nextCursor` until `pagination.hasMore` is false and concatenates the pages in
server order. A malformed or repeated cursor fails the script rather than silently
reporting a partial tally. Prints:

```json
{
  "total": 38,
  "byGate": [["ready_checks", 26], ["spec_check", 8], ...],
  "byCause": [["quality", 34], ["capacity", 4]],
  "byMessage": [["Missing task comment `[tech-design] <url>`.", 9], ...]
}
```

### `scripts/dead_on_arrival_class.py`

```
python3 dead_on_arrival_class.py [--baseline ids.json] [--out report.json]
```

Counts the class of `code` tasks the code-task lobster refuses to orchestrate
because no `[tech-design]` / `[tech-design-not-required]` marker comment was
posted when the task was filed. The class is measured over the WHOLE live
population (never over a reader-chosen window) and reported with task ids, so
the count can be read without opening each task.

Two detector traps are guarded against explicitly, because both have already
produced a published wrong number for this class:

- **Only the LATEST `[lobster-state]` blob counts.** A task that was born dead
  and later released keeps its original failure comment forever, so a
  history-scanning detector reports released tasks as instances (once measured:
  40 instead of 15).
- **The marker test is anchored to a comment PREFIX.** The lobster's failure
  message quotes both marker tokens verbatim ("Missing task comment
  `[tech-design] <url>` or `[tech-design-not-required] <reason>`."), so a
  substring search over a task's comment text finds the marker inside the
  comment that reports the marker's absence (once measured: class size 0 for a
  class that was still 15). A marker comment BEGINS with the token.

The report carries the class size, one record per instance (id, title,
assignee, priority, age in days, fingerprint, lobster-state timestamp), the
population size it was read over, the board's filing traffic per day, and any
read errors. A non-zero `readErrors` means the population is incomplete and
the figure must not be published — the script exits 1 in that case.

The report also carries `neverOrchestratedWithAnyFingerprint`, AC4's broader
literal predicate (ANY `failureFingerprint` + `lastOrchestratedAt: null` + empty
`prUrls`). It is a different figure from the marker class and the two must not
be conflated.

`--baseline` diffs the current id list against the previous pass's list
(`new` / `fixed` / `unchanged`), so a class size that moved is visible as a
movement rather than as a new number.

### `scripts/_common.py`

Shared helpers (`fetch`, `fetch_terminal_tasks`, `cutoff_utc`, `parse_iso`, `get_base_url`).
Not a standalone entry point — imported by the sibling scripts.
