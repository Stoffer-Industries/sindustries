---
status: approved
task_id: 183c9a57-d951-4cc7-8430-6f95f73d4fbd
task_type: code
product_spec: null
shipped_pr: null
shipped_date: null
---

# Incident queue: publish what it drops — tech design

## Links

- Task: `183c9a57-d951-4cc7-8430-6f95f73d4fbd` — "Stop the incident queue silently dropping stale entries — flag them and publish a stale count"
- Product spec: **none required** — `taskType: code`; the `**Spec:**` line is optional for code tasks (`WORKFLOW.md` → *Feature Factory v2 → Task Requirements → Code tasks*). The task description is the source of truth for the problem and the ACs; this design derives from it.
- Provenance: Quinn's incident-registry entry `reportable-ageing-window-silently-drops-open-entries` (re-measured and re-armed for 5 days with no work item behind it). This task **is** that work item.
- Behaviour source of truth: `docs/systems/agent-incidents.md`
- Implementation: `agents/lib/incident_state.py`, `agents/lib/incident_queue.py`
- Tests: `agents/lib/test_incident_state.py`, `agents/lib/test_incident_queue.py`
- CI job that runs them: `.github/workflows/ci.yml:133` — `python -m unittest discover -s agents/lib -p 'test_*.py'` (unittest, not pytest)

## Repositories / branches / worktrees

- Primary repo: `Stoffer-Industries/sindustries`
- Branch: `task-183c9a57-incident-stale-entries` (from `origin/main`)
- Worktree: `/Volumes/WD1/worktrees/rowan/task-183c9a57-incident-stale-entries` (created with `SINDUSTRIES_WORKTREE_ROOT=/Volumes/WD1/worktrees/rowan infra/guards/sindustries-worktree.sh task-183c9a57-incident-stale-entries`; the helper's default namespace is `quinn`, so the override is mandatory)
- No second repo. No PR yet — the design lives on the implementation branch; the implementation PR follows on the same branch.

## `.openclaw` changes needed

**None.** The change is confined to this repo's incident library and its system doc. The state files themselves (`brain/state/quinn-ops-state.json`, `brain/state/lox-incident-state.json`) are **read-only** inputs owned by Quinn and Lox — this design never writes them, so no `.openclaw` write is needed and no `[openclaw-needed]` comment is required.

## Problem, as measured

`reportable_incidents()` (`agents/lib/incident_state.py:540`) drops every entry whose `lastCheckedAt` is older than `REPORTABLE_MAX_AGE_HOURS` (72 h, `agents/lib/incident_state.py:99`) — the `continue` at `agents/lib/incident_state.py:561-563`. Nothing downstream can see the dropped set: `build_queue()` (`agents/lib/incident_queue.py:136`) publishes only `reportable` / `actionable` / `monitored` / `byOwner` (`agents/lib/incident_queue.py:187-192`), and `render_text()` (`agents/lib/incident_queue.py:219`) prints only those.

Measured over the union of both registries at one clock (2026-12-21T16:18Z): **69 active / 25 reportable / 44 dropped** — quinn 14 active / 12 reportable / 2 dropped; lox 55 / 13 / 42 dropped. **13 of the dropped carry `needsTom: true`** (1 critical, 5 high, 6 medium, 1 low), including the CRITICAL `production-platform-deploy-frozen-secret-argv-2026-12-05` (last checked 2026-12-05T11:00:50Z) and `mcp-gymtrack-authorization-retired-2026-12-08`. 37 of the dropped carry a `nextRetryAt` already in the past; 7 carry none at all.

The failure is not the age filter — a 72 h freshness window is a reasonable policy. The failure is that the filter is **silent**: Tom's incident queue reports a smaller, cleaner world while live needs-Tom findings are invisible to it. The queue must show what it is dropping.

## Design

### D1 — Staleness is an evaluation-time property, never a persisted one

The state files are owned by Quinn and Lox; this repo only reads them. Staleness also depends on `now`, so it cannot be baked into a stored record. Therefore the marker is computed at read time and attached to the **in-memory normalised record**. Nothing is written back to the registry.

Consequence for AC1: "retained and normalised with an explicit stale marker" is satisfied in memory — `stale` / `staleSince` are present on every normalised record, so any caller can distinguish a stale entry from a fresh one without re-deriving the window. A future persistence slice (not in scope) could write the marker back; that would need its own task because it touches another agent's owned files.

### D2 — One partition, two buckets, computed once

The class of bug is "the same cut-off applied in two places, each independently". Today `reportable_incidents()` drops by age and `needs_tom()` (`agents/lib/incident_state.py:568`) re-applies the same cut-off over its own input.

New public function in `agents/lib/incident_state.py`:

```
partition_incidents(incidents, *, now=None, max_age_hours=REPORTABLE_MAX_AGE_HOURS)
    -> {"fresh": list[dict], "stale": list[dict]}
```

Semantics, in this order:

1. `active_incidents(incidents)` (`agents/lib/incident_state.py:515`) — resolved / false-positive / archived entries are excluded from **both** buckets. A stale entry that has been resolved is not resurrected.
2. `scope == "task"` records are excluded from **both** buckets (task gates and handoffs belong to the Tasks API — the existing rule at `agents/lib/incident_state.py:559-560`).
3. Entries whose `lastCheckedAt` is missing are **fresh** (today's behaviour: "Missing timestamps are retained for backwards compatibility with legacy state", `agents/lib/incident_state.py:552-553`).
4. The remaining entries are split on `lastCheckedAt < now - 72 h`: older → `stale`, otherwise → `fresh`.

Both buckets are disjoint and exhaustive over the active, non-task-scoped set, so `len(fresh) + len(stale)` equals the number of active system incidents — a property the regression test asserts directly.

**Backwards compatibility:** `reportable_incidents()` becomes a thin wrapper over `partition_incidents(...)["fresh"]`, so every existing caller keeps today's exact behaviour — no silent change for any consumer of the library. `stale_incidents()` returns `partition_incidents(...)["stale"]` for callers that want only the dropped set.

### D3 — The marker: `stale` + `staleSince`

- `stale`: `bool`, default `False` on every normalised record (added to both normalisers, `_normalize_quinn_entry` `agents/lib/incident_state.py:143` and `_normalize_lox_entry` `agents/lib/incident_state.py:169`).
- `staleSince`: ISO-8601 UTC string or `None`. For a stale entry it is **the instant the entry crossed the window** = `lastCheckedAt + max_age_hours` (not `lastCheckedAt`, which is the observation time, and not `now`, which would move every time the queue is rendered). For a fresh entry it is `None`.

Because `staleSince` is derived, a caller can compute the entry's age without re-parsing `lastCheckedAt`, and the value is stable across renders — two renders at different instants produce the same marker for the same entry.

### D4 — `needs_tom()` gains `include_stale`

`needs_tom(incidents, *, now=None, include_stale=False)` (`agents/lib/incident_state.py:568`). Default `False` preserves today's behaviour for every existing caller. The queue calls it with `include_stale=True` over the **fresh + stale** set, so a stale `needsTom` entry is still surfaced. This is the AC3 mechanism: the entry that Tom must act on cannot become invisible because it aged.

### D5 — Queue buckets: additive only

`build_queue()` (`agents/lib/incident_queue.py:136`) keeps `reportable` / `actionable` / `monitored` / `byOwner` **exactly as they are today** — `reportable` stays "fresh + reportable", so existing counts stay comparable and no consumer's numbers move. New keys, all additive:

- `counts.stale` — number of stale entries
- `counts.staleByOwner` — per-owner split of the stale entries (same shape as `byOwner`)
- `counts.needsTomStale` — number of stale entries that still need Tom (the size of the invisible-to-Tom set)
- `stale` — list of stale entries, same entry shape as `monitored` plus `staleSince` and `needsTom`
- `staleNeedsTom` — list of stale entries that need Tom, same entry shape as `actionable` plus `staleSince`

Naming: `stale` / `staleNeedsTom` (camelCase, matching `readFailures` / `generatedAt`) for list keys; `stale` / `staleByOwner` / `needsTomStale` (camelCase) for count keys, matching the existing `byOwner` shape.

### D6 — `render_text()` prints the dropped set

`render_text()` (`agents/lib/incident_queue.py:219`) gains:

- A count line: `Incident queue: N actionable, M monitored, K stale (P need Tom).` — appended to the existing line at `agents/lib/incident_queue.py:242`; the `UNVERIFIED` variant at `agents/lib/incident_queue.py:239` keeps its shape and gains the same suffix. **The suffix is appended only when `K > 0`**, so a queue with nothing stale still renders the exact legacy first line (`Incident queue: N actionable, M monitored.`) — the heartbeat contract that `agents/lib/test_incident_queue.py::RenderTextTests` pins must not move for a clean queue.
- A stale-needs-Tom block, listing each entry's **slug (identity) and severity**, plus `lastCheckedAt`:

  ```
  ⚠ 1 stale incident(s) still need Tom action (not checked in >72h):
    - production-platform-deploy-frozen-secret-argv-2026-12-05 [critical] last checked 2026-12-05T11:00:50Z
  ```

- **The zero-reportable early return at `agents/lib/incident_queue.py:234` (`if not unverified and counts["reportable"] == 0`) must not swallow the stale block.** If `reportable == 0` but `needsTomStale > 0`, the queue still renders the stale-needs-Tom lines. That combination is precisely the failure this task exists to kill (a queue that looks empty while a critical finding ages out), so it is called out explicitly and asserted by a test.

### D7 — Stale ≠ resolved, and stale ≠ reopened

- A **resolved** entry never enters the stale bucket (D2 step 1).
- The "a new observation can reopen it with fresh evidence" rule (`agents/lib/incident_state.py:551-552`) keeps working without any change: when the owning lane writes a new `lastCheckedAt`, the entry becomes fresh again automatically, and the stale marker disappears on the next evaluation. No re-open path is added by this design.

## Implementation plan (one PR, four slices, mergeable in order)

**Slice 1 — state module** (`agents/lib/incident_state.py`)
1. `partition_incidents()` + `stale_incidents()`; `reportable_incidents()` becomes a wrapper; `needs_tom()` gains `include_stale`.
2. Normaliser markers `stale` / `staleSince` in `_normalize_quinn_entry` and `_normalize_lox_entry`.
3. Docstrings updated: `reportable_incidents()` no longer "drops" silently — it says *why* the fresh/stale split exists and that the dropped set is published by `stale_incidents()`.

**Slice 2 — queue module** (`agents/lib/incident_queue.py`)
4. `build_queue()`: compute the partition once, publish `counts.stale` / `counts.staleByOwner` / `counts.needsTomStale` and the `stale` / `staleNeedsTom` lists. The partition must be computed **once** per build — the current code calls `reportable_incidents()` and then `needs_tom()` over the result, and re-deriving the cut-off twice is exactly the inconsistency class being removed.
5. `render_text()`: the count suffix, the stale-needs-Tom block, and the `reportable == 0` guard.

**Slice 3 — system doc** (`docs/systems/agent-incidents.md`)
6. New section **"Stale entries (the 72 h window)"**: the window, the `stale` / `staleSince` markers, the new count keys (`stale`, `staleByOwner`, `needsTomStale`), the new list keys (`stale`, `staleNeedsTom`), the rule "stale ≠ resolved", and the rule "a refreshed `lastCheckedAt` reopens an entry".
7. The doc must state plainly that `reportable` **excludes** stale entries and that the stale set is published separately — so a reader of the old numbers does not read them as covering the dropped set.

**Slice 4 — AC evidence**
8. AC checklist in the PR body only (never in this doc, never ticked on the task), plus the `## System Spec` section naming `docs/systems/agent-incidents.md`.

## Test plan

Command (matches CI, `.github/workflows/ci.yml:133`):

```
python -m unittest discover -s agents/lib -p 'test_*.py'
```

Targeted while iterating:

```
python -m unittest agents.lib.test_incident_state agents.lib.test_incident_queue
```

New tests (unittest style, matching the existing suites):

- `test_incident_state.py`
  - `partition_incidents` puts a 100 h-old entry in `stale` and a fresh entry in `fresh`; `len(fresh) + len(stale)` equals the active, non-task-scoped count.
  - the stale record carries `stale is True` and `staleSince == lastCheckedAt + 72h`; the fresh record carries `stale is False` and `staleSince is None`.
  - a resolved / archived / false-positive entry is in neither bucket; a `scope: "task"` record is in neither bucket; a record with no `lastCheckedAt` is fresh (legacy retention preserved).
  - `reportable_incidents()` still excludes the stale entry (backwards-compatibility assertion — the change is additive, not a behaviour flip).
  - `needs_tom(..., include_stale=True)` surfaces a stale `needsTom` entry; the default (`include_stale=False`) does not.

- `test_incident_queue.py`
  - `build_queue()` publishes `counts.stale`, `counts.staleByOwner` and `counts.needsTomStale`; the per-owner split sums to `counts.stale`.
  - `render_text()` output contains the stale count.
  - a stale `needsTom` entry appears in `staleNeedsTom` and its **slug and severity** appear in the rendered text.
  - the `reportable == 0` path still renders the stale-needs-Tom block (the AC3 guard).
  - the existing suites stay green (no existing assertion changed).

## AC → verification matrix

| AC | Verification |
|---|---|
| **AC1** — stale entries retained and normalised with an explicit stale marker, distinguishable by callers | `agents/lib/test_incident_state.py` — `partition_incidents` returns the 100 h-old entry in `stale` with `stale is True` and `staleSince == lastCheckedAt + 72h`; `reportable_incidents()` excludes it (compat) |
| **AC2** — `build_queue()` publishes an explicit stale count and a per-owner split; `render_text()` prints that count | `agents/lib/test_incident_queue.py` — `counts.stale` and `counts.staleByOwner` present and consistent (per-owner sum == total); `render_text()` output contains the stale count |
| **AC3** — a stale `needsTom` entry is listed in the rendered output with slug and severity | `agents/lib/test_incident_queue.py` — stale `needsTom` entry lands in `staleNeedsTom`; its slug and severity appear in `render_text()`; the `reportable == 0` early-return path is asserted to still render the block |
| **AC4** — `docs/systems/agent-incidents.md` documents the stale bucket, the 72 h window and the new published count keys | Diff of `docs/systems/agent-incidents.md` in the same PR (section "Stale entries (the 72 h window)" naming `stale`, `staleByOwner`, `needsTomStale`, `stale`, `staleNeedsTom`) |
| **AC5** — regression test proves a >72 h `needsTom` entry still appears in the published/rendered queue and the published stale count is non-zero; existing suites stay green | `agents/lib/test_incident_queue.py::test_stale_needs_tom_survives_ageing_window` — fixture shaped like `production-platform-deploy-frozen-secret-argv-2026-12-05` (`needsTom: True`, `severity: critical`, old `lastCheckedAt`): `counts.stale > 0`, `counts.needsTomStale == 1`, the slug is in the rendered output; plus the full `python -m unittest discover -s agents/lib -p 'test_*.py'` run green |

## Risks / trade-offs

- **Additive-only bucket shape.** Stale entries are published in new keys rather than folded into `reportable`. Folding them in would change the meaning of every existing number and every existing consumer; publishing them separately keeps today's numbers comparable and makes the dropped set explicit. The cost is one more key to read.
- **Marker is in-memory only.** AC1 is satisfied for callers, not for the stored JSON. Persisting it would mean writing another agent's owned state files, which this repo does not do. Stated as an explicit boundary in D1.
- **`staleSince` is derived, not observed.** It says when the entry crossed the window, not when anyone last decided it was stale. A future re-check that refreshes `lastCheckedAt` makes the entry fresh and the marker disappears — that is the intended reopen path, not a lost marker.
- **Two functions now partition.** Callers that want the dropped set must ask for it (`stale_incidents()` / `include_stale=True`). The alternative — making `reportable_incidents()` return stale entries too — would silently change every consumer's numbers.
- **Unchanged:** the 72 h window value, the `scope: "task"` exclusion, the resolved/false-positive/archived exclusions, and the "missing timestamp = fresh" legacy rule.

## Open questions (for Quinn — none block Slice 1)

1. **Re-open mechanism.** This design assumes the sanctioned way for a stale entry to become live again is the owning lane writing a fresh `lastCheckedAt` (the behaviour `reportable_incidents()`'s docstring already describes). Is that right, or should staleness have its own field the owning lane clears? Assumption taken: **`lastCheckedAt` refresh is the re-open mechanism** — no new state field, no write from this repo.
2. **Should stale entries age out of the published set entirely?** Today a stale entry stays stale forever until an owner re-checks it. A "dropped after N days of staleness" rule would keep the published set bounded, but it would re-introduce exactly the silence this task removes. Assumption taken: **no second age-out rule** — the stale set is published in full.
3. **Should `reportable` include stale entries?** Assumption taken: **no** — `reportable` keeps its current meaning and the stale set is published separately, so no historical number silently changes meaning. If Quinn wants one combined "everything Tom might need" number, that is a one-line addition to D5 and I will fold it in on request.
4. **Threshold ownership.** The 72 h window (`REPORTABLE_MAX_AGE_HOURS`) lives in the state module and is shared by every consumer. This design does not change it.
