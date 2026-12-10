# Tasks board egress measurement — Neon transfer

Task: `f597a4a3-027e-4146-9276-2967a8e43b59` — *Reduce Tasks/Neon egress from full-thread polling*
Design: `docs/specs/tasks-neon-egress-reduction-tech-design.md` (§"Measurement and acceptance method")
Acceptance criterion: **AC1** — "A repeatable before/after measurement or representative 24-hour A/B confirms production Neon egress is projected at no more than 5 GB/month with normal visible Tasks-board usage, and records the measurement method and baseline."

This document is the measurement record. It has two halves: a deterministic lab comparison that runs on demand, and the production 24-hour Neon windows that close AC1. **Only the second half is still outstanding.**

---

## 1. Baseline (recorded before the change)

| Source | Window | Value | Notes |
| --- | --- | --- | --- |
| Production Neon consumption (Lox) | 2026-12-01 → 2027-01-01 | `5.53 GB` | Dominated by the visible Tasks board polling the full task list every 3 seconds. Staging and recovery-cutover traffic were negligible. |
| Extrapolated run rate (Lox) | same window | `~21.6 GB/month` | The figure the task quotes. |
| Design-time read of Neon consumption | 2026-12-09 (design pass) | `data_transfer_bytes = 1_677_477_162` | A point-in-time corroboration only. Its exact billing window is not recorded, so it is **not** used as the before/after result. |

The production baseline above is the number the candidate has to beat. The lab comparison below is what proves the *shape* of the win; the production windows are what prove it on the real traffic mix.

## 2. Deterministic lab comparison (repeatable)

### 2.1 Harness

`services/tasks-api/scripts/measure-list-egress.mjs` — run it with:

```bash
npx tsx services/tasks-api/scripts/measure-list-egress.mjs --tasks 120 --limit 50
# machine-readable:
npx tsx services/tasks-api/scripts/measure-list-egress.mjs --json
# usage (works under plain node):
node services/tasks-api/scripts/measure-list-egress.mjs --help
```

The harness:

1. Seeds a deterministic, production-representative dataset into a throwaway database — 120 tasks with realistic titles, ~1.2 KB descriptions, 3 tags, 2 comment-thread entries, 2 approval rows (`qa_agent`, `tech_design`), 2 attention owners and 1 dependency each. The PRNG seed is fixed (`20261210`), so a run is reproducible. The seeded rows are deleted at the end of the run unless `--keep` is passed.
2. Measures the two list-response shapes the board used to ship and now ships:
   - **before** — the `origin/main` list row: the full task contract (description, approvals, attention owners, dependencies, tags), mapped with the service's own `mapTask`, `comments: []` exactly as `origin/main` shipped it.
   - **after** — the bounded summary row, mapped with the service's own `mapTaskSummary` over the real `TASK_SUMMARY_SELECT` projection.
3. Simulates one hour of visible-board traffic:
   - **before** — a poll every 3 s, every poll a full body.
   - **after** — a poll every 30 s with a conditional read (`If-None-Match`), and one summary-visible write every 5 minutes. The 200/304 split is decided by the service's own `buildListEtag` / `ifNoneMatchMatches` helpers against the durable `TaskListRevision` row, and the writes are real database writes so the revision trigger has to fire for the harness to see a new body. (If the trigger does not advance the revision, the harness fails loudly instead of reporting an optimistic number.)
4. Projects both to 30 days under the visible-board assumption and checks the candidate against the 5 GB/month ceiling.

### 2.2 Recorded result

Run on 2026-12-10 against the local dev database (`postgresql://…@localhost:6432/sindustries_dev?schema=tasks_api`), seed `20261210`, 120 representative tasks, board page size 50, 8 visible-board hours per day:

```
Payload per list response
  before (full row)       171144 B (3423 B/row)
  after  (summary row)     23078 B ( 462 B/row)
  reduction               13.5% of the before payload

Simulated visible-board hour
  before @ 3s   1200 requests, 1200 full bodies, 205.37 MB/h
  after  @ 30s   120 requests,   12 full bodies, 108 304s, 276.94 KB/h

30-day projection (visible-board hours only)
  before                  49.29 GB
  after                   66.46 MB
  ceiling                 5.00 GB/month
  within ceiling          YES
  reduction factor        741.6x
```

Headroom: at the candidate cadence the 5 GB/month ceiling still allows ~3 700 representative rows on a single board page.

### 2.3 Assumptions and limits

- **Visible-board hours = 8 h/day, one board.** The projection scales linearly with that assumption; the harness takes `--visible-hours` so a different mix can be measured rather than argued about.
- **Body bytes only.** HTTP framing, TLS and compression overhead are not counted, so the real number is marginally higher than the projection on both sides.
- **One representative page.** The production board may hold more rows than one page; the harness reports the row headroom for that reason.
- **The lab figures are not the AC1 result.** AC1 is a production claim.

## 3. Production 24-hour A/B — **OUTSTANDING**

This is the part of AC1 that cannot be produced from a laptop: the API has to be deployed, and two comparable Neon consumption windows have to be recorded.

### 3.1 Procedure

1. Deploy the tasks-api change (API before or together with the Tasks client) and confirm the board is on the candidate cadence.
2. Record the **before** window: the same Neon `data_transfer_bytes` reading Lox used for the baseline, over a full 24-hour UTC window, with the exact UTC boundaries written down.
3. Record the **after** window: the same reading, same metric, another full 24-hour UTC window.
4. Normalise by observed hours if the windows differ, and by task-write count if the write mix differs materially.
5. Paste the raw readings below, compute the projection with the formula, and tick AC1 in the PR body only when the result is at or below 5 GB/month.

### 3.2 Formula

```text
monthly_projection_bytes =
  candidate_24h_data_transfer_bytes / observed_hours * 24 * 30
```

### 3.3 Record (to be filled in)

| Window | UTC boundaries | `data_transfer_bytes` | Observed hours | Task writes | Projected monthly bytes |
| --- | --- | --- | --- | --- | --- |
| Before (production) | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ |
| After (production) | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ |

Raw Neon console readings are recorded as aggregate numbers only — no DSNs, no task bodies, no user tokens.
