# Tasks board egress measurement — Neon transfer

Task: `f597a4a3-027e-4146-9276-2967a8e43b59` — *Reduce Tasks/Neon egress from full-thread polling*
Design: `docs/specs/tasks-neon-egress-reduction-tech-design.md` (§"Measurement and acceptance method")
Acceptance criterion: **AC1** — "A repeatable before/after measurement or representative 24-hour A/B confirms production Neon egress is projected at no more than 5 GB/month with normal visible Tasks-board usage, and records the measurement method and baseline."

This document is the measurement record. It has two halves: a deterministic lab comparison that runs on demand, and the production 24-hour Neon windows that close AC1. **Only the second half is still outstanding.** *(Superseded for AC1 by §4, 2026-12-14: Quinn's ruling `b3807791` retired the all-traffic capture windows — AC1 is closed on the board-only real-time measurement in §4. The window material in §1–§3 is kept as the historical all-traffic reading, and the two sentences it leaves unqualified are marked as retired below.)*

---

## 1. Baseline (recorded before the change)

| Source | Window | Value | Notes |
| --- | --- | --- | --- |
| Production Neon consumption (Lox) | launch billing period `2026-12-08T17:59:50Z` → read hour `2026-12-10T17:00:00Z` (**2.000 d**) | `5 531 371 392 B` (`5.53 GB`) | Dominated by the visible Tasks board polling the full task list every 3 seconds. Staging and recovery-cutover traffic were negligible. |
| Extrapolated run rate (Lox) | same period | `83.0 GB/month` (`2.766 GB/day`) | The defensible rate. The task description quotes `~21.6 GB/month`; that is these **same bytes over 7.68 d** — see the correction below. |
| Design-time read of Neon consumption | 2026-12-09 (design pass) | `data_transfer_bytes = 1_677_477_162` | A point-in-time corroboration only. Its exact billing window is not recorded, so it is **not** used as the before/after result. |

The production baseline above is the number the candidate has to beat. The lab comparison below is what proves the *shape* of the win; the production windows are what prove it on the real traffic mix.

**Correction — the scope label and the run rate (2026-12-14).** Both were wrong; the bytes were not. This is the same measurement with the right scope and the right divisor.

- **Scope.** The figure is the **branch counter** (`GET /v2/projects/odd-breeze-32823209/branches/{branch_id}` → `data_transfer_bytes`), whose scope at the read was the launch plan's **billing period** (`period_start 2026-12-08T17:59:50Z`) — **not** a "2026-12-01 → 2027-01-01" window. The counter reached 5 531 371 392 B in the hour starting `2026-12-10T17:00:00Z`, exactly **48.00 h** after period start (at 48 h it stood at 5 532 668 032 B; the 1 266 640 B difference sits inside one hour's bucket). The measured period is therefore **2.000 d**.
- **Rate.** `5.53 GB ÷ 2.000 d = 2.766 GB/day = 83.0 GB/month`. The retired `~21.6 GB/month` is these **same bytes over 7.68 d** (`5.53 × 30 / 7.68`) — a wrong divisor, not a different measurement.
- **The baseline and the before row now agree.** The before row (`2026-12-10T08:00:00Z` → `2026-12-11T08:00:00Z`) is `3 093 050 220 B / 24 h = 3.093 GB/day = 92.79 GB/month` — **1.118×** this baseline, **inside** this record's own band for comparable 24-hour totals (**−25.6 % / +29.5 %**, §3.1). Before this correction the two figures differed by **4.3×**, and that gap was this divisor error, not a property of the traffic.
- **What this does not change.** AC1's ceiling is **5.00 GB/month** — an absolute figure, not a multiple of the baseline. Every measured decomposition of the two reads is over it (shared 20 h **21.440 GB/mo = 4.288×**, the `15:00Z`-close after-window **24.855 GB/mo = 4.971×**, the `11:00Z`-close after-window **19.523 GB/mo = 3.905×**; §3.4), so **AC1 still fails on either window: this correction moves the baseline, not the verdict.** *(That window verdict is retired — per §4 (2026-12-14) AC1 is closed on the board-only real-time measurement: 192 457 B per board list response at the real cadence ⇒ 108.8 MB/month at 8 visible h/day = 2.2 % of the 5.00 GB/month ceiling (a floor — §4.1's rate is re-read after the next production deploy). No number in this bullet moves; the scope-and-rate correction above stands as the baseline's own correction.)* The reduction figures are unchanged and are **conservative** — measured against this baseline they are larger, not smaller.
- **Provenance.** Lox's original artefacts (the branch counter, the recovered `read_at`, the per-day series) delivered 2026-12-13; Quinn's derivation and her withdrawal of the 4.3× reading are on `f597a4a3` (comment `6e2673a1`, 2026-12-13T16:21:54Z). The scope label and the rate are corrected here because the record's owner makes them.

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

### 3.0 How the production readings are obtained — and why the before-window is anchored now

Neon's API exposes the production transfer for this project on **two** routes. They are **not** interchangeable for a window measurement, and the distinction decides the method.

**Route 1 — the hourly series. This is the window source.**

```bash
# project `sindustries` (odd-breeze-32823209) — the production Neon project.
# The proxy must be bypassed: the secret-egress proxy's MITM leaf is rejected by Python,
# so use `curl --noproxy '*'` (or urllib with an empty ProxyHandler).
curl --noproxy '*' -H "Authorization: Bearer $NEON_API_KEY" \
  "https://console.neon.tech/api/v2/consumption_history/v2/projects?from=<window-start>&to=<window-end>&granularity=hourly&org_id=org-dry-grass-92330972&metrics=public_network_transfer_bytes,private_network_transfer_bytes&project_ids=odd-breeze-32823209&limit=100"
```

It returns the transfer as one bucket per hour, each with `timeframe_start` / `timeframe_end` and its `public_network_transfer_bytes` (`private_network_transfer_bytes` is **0** in every bucket read). A 24-hour UTC window is therefore read directly out of the API in one call, with exact boundaries.

Four properties of this route matter, and all four were verified against the live route on 2026-12-10:

- **`to` in the past returns exactly the completed buckets of the window, with no partial tail.** The window `2026-12-09T08:00:00Z → 2026-12-10T08:00:00Z` returned exactly **24 buckets** (first start `08:00:00Z`, last start `07:00:00Z`, last end `08:00:00Z`), summing to **1 926 014 269 B**.
- **`to` in the future returns the in-progress hour as well.** A probe with `to = 2026-12-11T08:00:00Z` at 14:11Z returned 7 buckets, the last (`14:00Z → 15:00Z`) still accumulating at 11 514 965 B. **A read must never be taken before the window has closed**, and the read must assert the bucket count rather than trust it.

- **The series publishes a bucket essentially when it closes — the lag is ~2 minutes, not tens of minutes.** Measured against the live route on 2026-12-10: at `17:01:36Z` the bucket `2026-12-10T16:00:00Z → 17:00:00Z` was **already published and complete** (`153 028 037 B` — a value in family with its neighbours, not the small partial a just-opened hour carries), i.e. **1.6 min after that bucket closed**; and at `17:02:33Z` the series carried **47 buckets** from the period start through `2026-12-10T17:00:00Z`. **Consequence for the ≈`2026-12-11T09:15Z` read:** the `07:00Z → 08:00Z` bucket that closes A is published by ≈`08:02Z`, so the read has **≈73 min of margin** — the bucket-count assertion cannot fail there on a late publication. If it does fail, the cause is something else, and §3.1 classifies it rather than re-anchoring by reflex.

- **The history's lower bound clamps, and it clamps silently.** The v2 history is readable only from `max(now − 7 days, the billing-period start)`, and a `from` older than that is not an ordinary error: it is either refused with HTTP 406, or **accepted with HTTP 200 and quietly truncated** to the earliest bucket the route will return. Measured against the live route on 2026-12-10 (re-measured independently by Ash at 16:13Z):

  | `from` | Result |
  | --- | --- |
  | `2026-12-03T16:00:00Z` (now − 7 d − 25 m) | **HTTP 406** — "specified date-time range start is outside the boundaries of the specified granularity" |
  | `2026-12-03T17:00:00Z` (now − 7 d + 35 m) | **HTTP 200**, earliest bucket still `2026-12-08T18:00:00Z` — no error, no warning |
  | `2026-12-08T17:59:50Z` (the billing-period start) | **HTTP 200**, earliest bucket still `2026-12-08T18:00:00Z` |

  The 200-truncation band is **narrow and moves with `now`**: re-probed at `2026-12-10T17:04:41Z`, the *same* `2026-12-03T17:00:00Z` `from` now returns **HTTP 406**, because the rolling 7-day bound (`now − 7 d` = `2026-12-03T17:04:41Z`) has moved past it. A clamp is therefore detected on **every** read, not demonstrated once and then assumed.

  The floor is the billing period: `period_id fa083ad3-7dee-44c1-9372-6562b8e08516`, `period_plan "launch"`, `period_start 2026-12-08T17:59:50Z`, first consumption bucket `2026-12-08T18:00:00Z`. The rolling 7-day bound currently sits *below* that floor, so the period start binds today; from `2026-12-15T18:00:00Z` the rolling bound becomes the binding one.

  Four consequences, all of which change what the read has to do:

  1. **The read has an expiry, and A's is `2026-12-17T08:00:00Z`.** A starts `2026-12-10T08:00:00Z`, and the rolling floor passes it seven days later. After that, A is no longer re-readable, and **the ≈`2026-12-11T09:15Z` read is the only surviving witness of it** — so the per-bucket series is retained, not just the total. **The same rule binds the after window:** its series stops being re-readable seven days after its own start, so the after window's per-bucket series is retained for the same reason. That matters more for the after window than for A: the after read is the decisive evidence for AC1 (§3.1 step 5), and a **level** difference between two full 24-hour windows partly cancels while a **shape** difference does not — the shape evidence *is* the per-bucket series.
  2. **The `first timeframe_start == window start` assertion is load-bearing, not decorative.** On the clamped probe above, the bucket-count assertion *passed* (46 buckets returned for a 46-bucket expectation) and only the first-bucket assertion failed — a clamped read looks exactly like a normal one to a count-only check.
  3. **The named fallback stays available.** Re-anchoring to `2026-12-11T08:00:00Z → 2026-12-12T08:00:00Z` sits inside both bounds and stays re-readable until ≈`2026-12-18T08:00:00Z`.
  4. **The clamp has three shapes, and two of them are silent.** A `from` older than `max(now − 7 d, period_start)` is **refused** (HTTP 406); a `from` inside the readable range but before the period start is **accepted with HTTP 200 and quietly truncated** to the first bucket the route will return; and a window that lies **entirely** before the period start returns **HTTP 200 with zero buckets** (measured `2026-12-05T00:00:00Z → 2026-12-06T00:00:00Z` at `17:04:41Z`). Only the first shape is loud, so the script treats the second and third as clamps rather than as empty reads.

**Route 2 — the cumulative counter. This is a sanity band, not a window.**

```bash
curl --noproxy '*' -H "Authorization: Bearer $NEON_API_KEY" \
  https://console.neon.tech/api/v2/projects/odd-breeze-32823209/consumption
```

This returns a single cumulative `data_transfer_bytes` with no `timeline` array; `start_time`, `end_time` and `granularity` are ignored. It was 429 for part of 2026-12-10 and answered HTTP 200 at 14:11Z, again at 14:15:36Z, and again at 15:02:20Z.

**The counter is not a window measurement, and the byte-exact agreement measured at R0 is anchor-scoped, not a property of the two routes.** The evidence:

| Counter read | `data_transfer_bytes` | Where it sits against the hourly series | The counter's own as-of instant, bracketed |
| --- | --- | --- | --- |
| R0, 2026-12-10T08:06:24Z | 4 226 048 051 | equals the 38-bucket sum `2026-12-08T18:00Z → 2026-12-10T08:00Z` **exactly** (delta 0) | inside the `2026-12-10T07:00Z → 08:00Z` hour — the cumulative crosses the value exactly at the `08:00:00Z` boundary |
| 2026-12-10T14:11:00Z | 4 820 952 451 | 155 058 167 B **into** the `12:00Z → 13:00Z` bucket; 40 047 616 B short of the `13:00Z` cumulative | inside the `2026-12-10T12:00Z → 13:00Z` hour |
| 2026-12-10T14:15:36Z | 4 820 952 451 | **unchanged** from the 14:11Z read | unchanged — the counter did not refresh in 4 m 36 s |
| S3, 2026-12-10T15:02:20Z | 5 024 683 861 | **behind** the published series: the series' cumulative at `2026-12-10T15:00:00Z` was `5 058 364 591` (the `14:00Z → 15:00Z` bucket = `80 029 885 B`), so the counter was **33 680 730 B short of it** and 46 349 155 B into that hour | inside the `2026-12-10T14:00Z → 15:00Z` hour — i.e. it trails the published series by the part of the hour it has not yet accumulated |
| S4, 2026-12-10T17:02:33Z | 5 231 744 810 | equals the series' cumulative through `2026-12-10T16:00:00Z` **exactly** (delta 0), and trails the series' latest published bucket (`16:00Z → 17:00Z`, `153 028 037 B`) by exactly that one bucket | at the `16:00Z → 17:00Z` boundary — the counter's as-of instant is the bucket boundary, ~2 min behind the wall clock |

The counter is neither a continuous meter nor a frozen one: it did not move between 14:11Z and 14:15:36Z, and it had moved by 203 731 410 B by 15:02:20Z. What it *is* is a cumulative figure whose **own as-of instant is not the instant of the read** — and because every reading falls inside a published bucket, that as-of instant can be bracketed against the hourly series, which is what the last column records. The bracket is what makes the differential below decidable rather than merely suspicious.

**Correction (measured live at `2026-12-10T17:02:33Z`): the counter *trails* the published series; it does not lead it.** The explanation this paragraph used to give was wrong in both halves — the series does not lag by tens of minutes (it publishes a bucket ≈2 min after it closes, see the route-1 properties above), and the counter does not carry traffic from a not-yet-published hour. At `17:02:33Z` the counter (`5 231 744 810`) was **exactly** the series' cumulative through `16:00:00Z` (delta 0) and trailed the series' latest published bucket by exactly one bucket (`153 028 037 B`); at `15:02:20Z` it was `33 680 730 B` short of the `15:00:00Z` cumulative. So the counter's offset against the buckets is a **trailing** offset of varying size (33 680 730 B at 15:02Z; one whole bucket at 17:02Z) — bounded by the series' publication lag on one side and by the counter's own refresh cadence on the other, and never a fixed lag. Consequently:

- **`R1 − R0` is not a 24-hour window — and the error is large, not marginal.** Bracketing the two readings gives the counter's own as-of instants: at R0 it was in the `07:00Z → 08:00Z` hour, at 14:11Z it was in the `12:00Z → 13:00Z` hour. Those two as-of instants are **4 h 00 m to 6 h 00 m apart**, even though the two *reads* were 6 h 05 m apart. So `R1 − R0 = 594 904 400 B` is the traffic of roughly a quarter of a day, not of a day: a real 24-hour window in the same period sums to **1 926 014 269 B**, so the differential captures **30.9 %** of a 24-hour window and understates it by **3.24×**. Projected over 30 days, the differential reads **17.85 GB/month** against **57.78 GB/month** for the true 24-hour window. Had it been used as the before-window it would have understated the baseline by more than a factor of three — and in the *favourable* direction, i.e. it would have made the 5 GB/month target look easier than it is. The differential is therefore not a sound basis for the AC1 window, and is retired.
- **A difference between the counter and the bucket sum is not evidence that the window is void.** A counter-vs-bucket difference is fully explained by the counter's own offset, and must not be read as a billing-period reset.
- The counter stays useful in two ways: as the **R0 pre-change anchor** (the cumulative figure read before the change shipped) and as a **coarse sanity band** on the window.

**The window is the bucket sum.** §3.3 records the bucket sum as the window, with its UTC boundaries and its bucket count; the counter is recorded next to it as the cross-check, named as a counter, with its as-of instant.

**Deployment gate.** PR #1179 must not be merged before the before-window is recorded. The task's own production traffic is the only material contributor to these counters (the staging work lives in its own database and was measured as negligible), so the window is a valid production window only while the deployed board is the pre-change one. The read is also the **push gate**: nothing is pushed to the PR branch until the read is recorded, so the single record commit carries the numbers and the approval it spends is spent once.

**The before-window is ruled, not chosen.** Quinn ruled the before-window on 2026-12-10 (PR #1179 comment `7590833948`, and the task comment on `f597a4a3`): the AC1 before-window is **A = `2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z`** (24 hourly buckets), read at ≈`2026-12-11T09:15Z` with `scripts/read-neon-egress-window.mjs`. The choice is recorded here, before the number is known, so that it cannot be revisited afterwards:

1. **AC1 is a before/after comparison and the daily profile is not flat.** The three closed 24-hour windows already measured from the v2 history read **2 960 322 631 B / 1 724 440 000 B / 2 286 469 820 B** — a ±40 % swing. Enumerating every adjacent 24-bucket window in the readable series (23 windows over the 46 closed buckets `2026-12-08T18:00:00Z → 2026-12-10T16:00:00Z`, re-measured at 16:31Z) puts the daily-total spread at **−25.6 % / +29.5 %** around the mid-series figure, with a max/min ratio of **1.7398** (`1 701 515 463 B` at `2026-12-08T23:00:00Z` to `2 960 322 631 B` at `2026-12-08T18:00:00Z`) — so the ruling's ±40 % is a valid, slightly loose band for 24-hour *totals*. The swing is not only a level change, though: the same **closed** hours `08:00Z → 16:00Z` measured **1 005 696 759 B on 2026-12-10 against 484 987 074 B on 2026-12-09**, a matched-hour ratio of **2.0737**. A level difference partly cancels between two full 24-hour windows; a shape difference does not. The before-window therefore has to sit as close to the deploy as the data allows, and the measured reduction is read against a band, never as a point estimate.
2. **A is the only candidate that is entirely pre-change and closest to the deploy.** A closes at `08:00Z` and is read at ≈`09:15Z`. **The gap between the end of the before-window and the change's first live traffic is not ≈1–2 h: it is the read-to-deploy latency, and it is not knowable until the deploy lands**, because the ruling's own order of operations puts the deploy *after* the read (read → record → push → re-review → merge → deploy). The after-window is **defined once, in §3.3's `ruled-window: after` block**: the 24 h that begin **24 h after** the change's first live traffic — a window in which **every bucket is wholly post-change**, so the deploy itself never falls inside an "after" bucket. The before and after windows are therefore separated by *(gap + 48 h)*, not by 1–2 h. B (`2026-12-09T08:00:00Z → 2026-12-10T08:00:00Z`) closes a full 24 h earlier, so its separation would be ≈26 h longer. A still wins — on grounds 1 and 3 — but the gap is a **measured cell in §3.3**, not an assumption, and the confound it creates is recorded on the success path as well as on the failure path.
3. **A continues directly from the R0 anchor.** R0 is the cumulative at `2026-12-10T08:00:00Z`, so `R0 + A` is one continuous 62-bucket cumulative (`2026-12-08T18:00:00Z → 2026-12-11T08:00:00Z`); the before-row ties to the anchor exactly, with no re-anchoring step.

**The ruling's evidentiary basis is mechanically checkable, and it reproduces byte-exactly.** Re-verified against the live route on 2026-12-10T16:31Z: each of the three quoted 24-hour totals maps to exactly one contiguous 24-bucket window in the series — `2 960 322 631 B` → `2026-12-08T18:00:00Z`, `1 724 440 000 B` → `2026-12-09T00:00:00Z`, `2 286 469 820 B` → `2026-12-09T13:00:00Z` — delta 0 on all three. The same pull re-verified the R0 anchor: the cumulative through `2026-12-10T08:00:00Z` is `4 226 048 051`, delta 0, so `R0 + A` is a clean identity a reviewer can check rather than a claim.

**B keeps a different job: the method's reproducibility anchor, not the baseline.** The byte-identical reproduction of B (24 buckets, `1 926 014 269 B`) is the proof that the script reads the series correctly. It is cited in §3.1 as the script's validation and must never be quoted as the baseline.

**The fallback is named now, so it cannot be chosen after the fact.** If A's read fails any assertion (bucket count ≠ 24, first `timeframe_start` ≠ window start, last `timeframe_end` ≠ window end, a gap or overlap, or the window not yet closed): **do not merge, and do not silently substitute B.** **Classify the failure first (§3.1):** a bucket-count shortfall whose first bucket starts *exactly* at the window start is a **publication lag** — the series has not published the window's final bucket(s) yet, so the response is to **re-read the same window later**, keeping the window identical; only a first bucket that starts *later* than the window start is the **clamp** that makes the re-anchor below apply. Prefer re-anchoring to the next complete 24-hour pre-change window and recording the 24 h delay. If the history's lower bound (the v2 history refuses a `from` before `max(now − 7 d, 2026-12-08T17:59:50Z)`) makes that impossible, fall back to B and record the confound in the same §3.3 row — the ≈26 h gap, the ±40 % daily swing, and B's bucket count and boundaries. **The baseline is never whichever number looks better.** The fallback is **not** a hole in the record's guard: the fill compares the read against the ruled window (§3.3's `ruled-window` block) and refuses a wrong-window read, and a re-anchor to the fallback is **declared** in that same block — the fallback window, the delay and the confound — so the fallback stays usable and stays visible in the record as a re-anchor in the same §3.3 row. And the set is **enforced**, not only declared: that same block lists the allowed fallback windows and the delay each one owns, so the fill refuses a re-anchor that names any other window or any other delay — the fallback can be **used**, never **chosen**, after the fact.

**A pre-read bound on the required reduction — explicitly not the baseline.** The first 8 closed buckets of A (`2026-12-10T08:00:00Z → 2026-12-10T16:00:00Z`) measured **1 005 696 759 B** at 16:31Z, i.e. 125 712 095 B/h; carried flat across 24 h that is ≈3.02 GB/day ≈ **90.51 GB/30 d**, so AC1's 5 GB/month ceiling requires a **≈94.5 % reduction**. It is recorded so the size of the change is not a surprise, and it is **not** the baseline: the baseline remains A's full 24-bucket sum, read at ≈`2026-12-11T09:15Z`, and these first 8 hours are never re-used as a stand-in for it.

### 3.1 Procedure

1. Record the **before** window: read the hourly series for the 24-hour UTC window that ends when the pre-change code is still the only thing serving production — the window is ruled: `2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z` (see §3.0). The window closes before the merge, and the read happens after it closes.
2. Merge and deploy the tasks-api change (API before or together with the Tasks client), then confirm the board is on the candidate cadence.
3. Record the **after** window: the **same route**, the **same metric**, the **same 24-bucket window length**, another full 24-hour UTC window, taken after the deployment — and the window itself is the one **derived from the change's first live traffic** (§3.3's `ruled-window: after` block), never one chosen at read time.
4. Normalise by observed hours if the windows differ, and by task-write count if the write mix differs materially. The two task-write counts are **snapshots**, so they are taken at the **same lag after their own window's close** (§3.3); if the lags differ, the differing lag is recorded next to its count and the comparison says so. The formula is in §3.2, and §3.2 also says what **"materially"** means — it is decided by the comparison against the recorded confound band, not by a threshold picked afterwards.
5. Paste the raw readings below and compute the projection with the formula. **AC1 is not ticked by this PR.** AC1 needs the after-window, which only exists once this PR is merged, deployed and has run for 24 h; the AC1 line (the task's AC1 text verbatim, ticked, annotated to §3.3) is delivered by the follow-up delivery PR that follows the after-window read.

The read is performed by `scripts/read-neon-egress-window.mjs`, which asserts its own shape and refuses to report a number if any assertion fails: exactly 24 buckets, first `timeframe_start` = the window start, last `timeframe_end` = the window end, buckets contiguous with no gaps or overlaps, and the window already closed (it rejects a window whose end is still in the future, because the API returns the in-progress hour for one). It also reads the cumulative counter with `--counter` for the §3.3 sanity band, and never prints the API key. The counter route is **intermittently rate-limited** (HTTP 429 — observed at `2026-12-10T17:04:41Z`): the script then reports the band as `UNAVAILABLE` and **still reports the window**, because a 429 on the band never touches the window number. If the §3.3 counter row needs a value, re-read the counter on its own; the window read needs no retry.

**The script emits the per-bucket series, so the retained witness and the number are the same response.** The window's history expires (§3.0), so the series that comes with *this* read is the only surviving witness of it and cannot be re-derived from a total later. The script therefore carries the collected series in its own result — the `series` field, an array of `{timeframe_start, timeframe_end, public_network_transfer_bytes, private_network_transfer_bytes}` in the API's own field names — and the **record read is taken with `--json`**, so the pasted output in §3.3 *is* the series. The table mode prints the same series as per-bucket rows. No sidecar capture and no separate re-read is used: the series and the number in the §3.3 row above come from one response by construction, and the pushed script reproduces that read exactly. The result also carries **`read_at`** — the read's own as-of instant — which is what a DERIVED window's closure is checked against (a window that has not closed cannot have a read).

**A shortfall and a clamp are different failures, and the script now says which one it is.** The bucket-count assertion fails in two different ways, and they need opposite responses, so they are never reported as one failure:

- **Window not on the hour** — the window's boundaries are not on the hour the hourly series is measured on, so **no read can satisfy it**. The script prints `cause: WINDOW NOT ON THE HOUR` and refuses **before** the read. This is neither a publication lag nor a clamp: a clamp means the history's lower bound truncated the read, and a lag means the data is not published yet — neither is true of a window that was never measurable. **Floor the instant to the hour and read again.** (A window DERIVED by the fill can never be misaligned: the derivation floors the recorded deploy instant itself.)
- **Publication lag** — the first bucket starts *exactly* at the window start, but the series has not published the window's final bucket(s) yet. The script prints `cause: PUBLICATION LAG`. **Re-read the same window later**: the window does not change, only the data is not there yet. Do **not** re-anchor, and do **not** substitute another window.
- **Clamp** — the first bucket starts *later* than the window start, so the history's lower bound has silently truncated the read. The script prints `cause: CLAMP`. Apply the **named fallback** in §3.0 (re-anchor to one of the windows §3.3's `fallbacks` list fixes in advance) and record the re-anchor, **the delay that window owns** and its confound in the same §3.3 row — the fill refuses a delay the named window does not own. Never substitute a window silently.

In every case the script **exits 1 and reports no number**. The gate is hard; the classification only says how to respond, never that the number may be used.

**Each fallback tier is stated with its AVAILABILITY, not only its name.** A named tier that cannot be read at the moment it is needed is not a fallback: it sends the operator into a second refusal with no named response.

- **Tier 1 — `2026-12-11T08:00:00Z → 2026-12-12T08:00:00Z` (owned delay `+24 h`).** Not closed until `2026-12-12T08:00:00Z`, so the script **refuses it before then** (`the window ends … which is in the future`); readable from ≈`2026-12-12T09:15Z`, and re-readable until ≈`2026-12-18T08:00:00Z`. **Availability is not suitability:** it is a usable before-window only if the deploy has **not** landed inside it. The change ships with this PR, so from the deploy onward tier 1 is a **mixed** window — at most its pre-deploy sliver is pre-change traffic — and a **mixed** before-window cannot support a reduction figure. It does not overlap the after-window: that window (§3.3's `ruled-window: after` block) begins 24 h after the deploy, and the deploy is later than A's read, so tier 1 has closed before the after window opens. The disqualifier is the mixing, not an overlap.
- **Tier 2 — B, `2026-12-09T08:00:00Z → 2026-12-10T08:00:00Z` (owned delay `−24 h` — the window is 24 h *earlier* than A).** Closed and readable now, but reachable only through a **clamp** — and by the time a clamp becomes possible (A's expiry, `2026-12-17T08:00:00Z`) **B has itself fallen below the floor** (`now − 7 d` = `2026-12-10T08:00:00Z` = B's own end). Above the floor is not the same as usable as a baseline: B is the method's reproducibility anchor (§3.0), **never** the baseline.
- **So no tier is reachable at the ≈`2026-12-11T09:15Z` read, and none is usable at the only moment the door can open.** The read's failure response there is the **re-read of the same window**, not a re-anchor. The re-anchor path opens **only** from a **CLAMP**: the `ruled-window` block's `reanchor` must name its cause (`"cause": "CLAMP"`), and the fill refuses any other cause — so a publication-lag shortfall can never take the re-anchor door the tool's own message forbids. **Which** fallback it may select is enforced too: §3.3's block lists the allowed fallback windows and the delay each owns, and the fill refuses a declaration naming any other window or any other delay. And the door is closed in practice as well as in theory — a clamp needs the floor past A's start, which is A's expiry (`2026-12-17T08:00:00Z`), by which time the deploy has landed inside tier 1 and tier 2 no longer exists at all.

**The two failure classes §3.0 names but §3.1 answered no response for now have one.** A **gap or overlap** in the series (buckets not contiguous, or two buckets sharing a boundary) and a **last-bucket-end mismatch** (the final bucket's `timeframe_end` ≠ the window's end) are neither a publication lag nor a clamp: the window is the same window and the data claims to be complete, so **no re-anchor is available or permitted**. The named response is: **re-read the same window later, keeping the window identical** (the series can publish in an order that breaks contiguity); **if it persists, record it in §3.3 and route it** — the gap/overlap or the end mismatch, the read's own output and the instant of the second read — rather than merging on a number whose shape is wrong. **Never a silent re-anchor**, and never a re-read that quietly substitutes another window. At the ≈`2026-12-11T09:15Z` read the publication lag is not a live risk (measured: the bucket that closes A is published ≈2 min after it closes — ≈73 min of margin), the truth at the ≈`2026-12-11T09:15Z` read is the opposite of the old sentence: the **rolling floor sits ≈38 h below A's start** (`max(now − 7 d, 2026-12-08T17:59:50Z)` = `2026-12-08T17:59:50Z` against A's `2026-12-10T08:00:00Z`) and **only reaches A's start at A's own expiry** (`2026-12-17T08:00:00Z`, when `now − 7 d` = A's start), so a **clamp — which needs the floor to have passed A's start — cannot happen at that read**: a shortfall there can only be a **publication lag**, and the response is to **re-read the same window later, keeping the window identical** — never a re-anchor.

**The first-bucket assertion is a hard gate on the after-read too.** The before-read and the after-read run the same script with the same assertions; the after-read's first bucket must equal *its own* window start exactly as the before-read's does, and the clamp rule applies to it identically. This is the gate that matters most on the after-read: a silently clamped after-read understates the after-window and therefore **inflates the apparent reduction** — the direction that would make AC1 look better than it is.

```bash
NEON_API_KEY=… node scripts/read-neon-egress-window.mjs \
  --from 2026-12-10T08:00:00Z --to 2026-12-11T08:00:00Z --expect-buckets 24 --counter --json
```

The script was validated end-to-end on 2026-12-10 against a closed window that had been measured independently: for `2026-12-09T08:00:00Z → 2026-12-10T08:00:00Z` it returned exactly 24 buckets summing to **1 926 014 269 B**, matching the independent measurement to the byte, and it rejected a not-yet-closed window with a non-zero exit. The read is taken **after** the window closes, never before.

**The series emission was validated the same way, before the record read.** On 2026-12-10T17:4xZ the amended script was run against the same closed reproduction window: exit 0, `series` length **24**, `sum(series.public_network_transfer_bytes)` **byte-identical to the window total** `1 926 014 269 B` (and to the independently measured figure), every bucket exactly 1 h wide, first `timeframe_start` = the window start and last `timeframe_end` = the window end. A 4-bucket window (`2026-12-10T00:00:00Z → 2026-12-10T04:00:00Z`) was run as the shape check: `series` length 4, the series sum equal to the reported total, and the same rows printed by the table mode. So the series the record read will paste is the series behind its own number, not a re-read.

### 3.2 Formula

```text
monthly_projection_bytes =
  candidate_24h_data_transfer_bytes / observed_hours * 24 * 30

bytes_per_observed_hour =
  data_transfer_bytes / observed_hours

bytes_per_touched_task =
  data_transfer_bytes / touched_task_count

reduction_ratio_hours_normalised =
  after.bytes_per_observed_hour / before.bytes_per_observed_hour

reduction_ratio_write_mix_normalised =
  after.bytes_per_touched_task / before.bytes_per_touched_task
```

`observed_hours` is the window's own bucket count; `touched_task_count` is the `Task writes` cell's number — the count of **distinct task rows whose last write fell in the window**, which is **not** a count of writes, so the normalised unit is a **touched task**, not a write.

**"Materially" is decided by the comparison, not by a threshold chosen afterwards.** §3.1 step 4 asks for the write-mix normalisation "if the write mix differs materially"; until now nothing in this record said what *materially* meant, so the rule is fixed here — **before the after-window exists**, so it cannot be picked after the fact, which is the whole point of this record. Both ratios are always computed. The write mix is **material** exactly when normalising by it would move the reduction **beyond the confound band the comparison already carries** — the §3.3 band's **−25.6 % / +29.5 %** spread across comparable 24-hour totals. Inside that band the mix shift is smaller than the noise already in the comparison and the hours-normalised ratio is the one reported, with the write counts recorded beside it; outside it the reduction is read as a **band spanning both ratios**. No numeric threshold on the write counts is invented, because the question is not "how different are the counts" but "would the answer change beyond the noise".

**The write-mix normalisation divides two lower bounds, so it cannot strengthen the claim.** Both write counts are **lower bounds** on their window's distinct rows (§3.3), so `bytes_per_touched_task` is inflated on **both** sides by an unknown amount — the inflation's size depends on the write mix near each window's close, which is the mix that drives egress. The counts are taken at the **same lag** after their own windows' closes (§3.3), so both sides drop the **same kind** of row, but not necessarily the same **number** of rows: the normalised ratio's error is **two-sided and unquantified**, and it may point either way. The rule: the write-mix-normalised ratio **never replaces** the raw comparison on its own — it is reported beside it, the reduction is read as a band, and a band that holds only under the normalised ratio is reported as **confounded**, not as a reduction.

### 3.3 Record (to be filled in)

**The ruled window lives in ONE authoritative place, and the fill compares the read against THAT place (Quinn, PR #1179 comment of `2026-12-10T20:49:11Z`).** The before-window is ruled, not chosen (§3.0): **A = `2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z`**, 24 hourly buckets. That ruling is stated here in the only place the fill reads it from — the fenced JSON block anchored by the HTML comment `<!-- ruled-window: before -->` below — and **not** in the §3.3 table cell the fill rewrites. A guard that compares a read against a cell it rewrites is **circular**: the cell always matches whatever arrived, so a wrong-window read passes and the ruled window is silently replaced by whatever was read — the "silently substitute B" failure §3.0 forbids. The rule the fill enforces is therefore stated against a place it does not write.

<!-- ruled-window: before -->

```json
{
  "ruled": {"from": "2026-12-10T08:00:00Z", "to": "2026-12-11T08:00:00Z"},
  "buckets": 24,
  "fallbacks": [
    {"window": {"from": "2026-12-11T08:00:00Z", "to": "2026-12-12T08:00:00Z"}, "delay_hours": 24},
    {"window": {"from": "2026-12-09T08:00:00Z", "to": "2026-12-10T08:00:00Z"}, "delay_hours": -24}
  ],
  "reanchor": null
}
```

<!-- ruled-window: after -->

```json
{
  "derive": {"start_offset_hours": 24, "length_hours": 24, "align": "hour"},
  "deploy_instant": "2026-12-11T11:12:48Z",
  "buckets": 24
}
```

<!-- projection-admissibility: after -->

```json
{"status": "PENDING"}
```

**The after row is fail-closed on queue-projection admissibility.** Every compact-projection queue pass writes an append-only start/completion pair to the local projection ledger. The capture builds the fenced artifact above from that ledger for the exact derived after window, one row per UTC hour. `fill_record.py` refuses the after row unless all 24 hours have at least one completed queue pass with a positive `hydratedTaskCount`, no unmatched start, and a maximum omission count of zero. A blind, vacuous, or missing-instrument hour is therefore excluded by refusing the whole after-window record; it can never masquerade as lower egress. The filled artifact records the per-hour run count, non-vacuous run count, maximum hydrated-task count, agents and omission maximum next to the measurement it admits.

**The non-vacuity field was added during the first measured hour.** PR #1215 merged at `2026-12-12T11:33:09Z` (`396063f8`). Completion rows written before schema v2 that lack `hydratedTaskCount` are read as zero and cannot establish coverage. The two earlier passes in that hour — Ash's at `11:12:50Z` and Quinn's at `11:17:13Z` — therefore remain visible but vacuous. The first schema-v2 Rowan pass ran from `11:33:26Z` to `11:33:50Z`, successfully hydrated 49 unique tasks and reported zero omissions, so the `11:00Z` hour has qualifying evidence under the final instrument rather than being grandfathered by the old schema.

**A torn trailing write is EVIDENCE, and it poisons exactly the hour it belongs to.** The ledger is shared and append-only, so a lane killed between its write and the newline leaves a partial last line. `scripts/check_projection_admissibility.py` no longer treats that partial line as an unreadable ledger: it is reported as `tornWrite` evidence (line number, byte offset, byte length, the fragment itself and the timestamp recovered from it) and the hour the recovered timestamp falls in is marked **not admissible** — so a torn write can never leave a partially-written hour looking like a clean one. A tear whose timestamp cannot be recovered refuses the whole window, because an unplaceable tear belongs to no hour and must not be assumed harmless. Every other malformed line stays a hard error, and the artifact is still written before the refusal so the evidence survives.

**The tear is repairable, so a torn write is not a permanent poison.** `python3 scripts/check_projection_admissibility.py --ledger <path> --repair` truncates the ledger back to its last complete line; the torn bytes are copied to a sibling `<ledger>.torn-<UTC instant>.bak` first, so the evidence of the tear stays on disk. The truncate happens under an exclusive lock and only after re-reading the tail, so a lane write that lands mid-repair is never cut away — and the guarantee is carried by the code, not by this sentence: every writer takes that same exclusive lock around its append (`flock` is advisory, so it only coordinates writers that take it too), and the repair re-checks the file size after the backup write and **refuses to truncate a ledger that grew**, leaving the tear in place to be repaired again. A clean ledger is a no-op. The after row is re-measured after a repair — the repaired window is measured from the ledger as it stands, never from the repair.

**A test may never write to the live ledger.** The writer takes its path from `TASKS_QUEUE_PROJECTION_LEDGER` and otherwise defaults to the live `~/.openclaw/state/task-projection-runs.jsonl`; the writer now **refuses** to write that live path when the process is a test run (pytest, `python -m unittest`, or a `test_*.py` entry point), so a test must point the environment variable at a temporary file. A test that writes to the live ledger pollutes the very evidence the measurement admits, and the synthetic rows such a run leaves behind are indistinguishable from real lane activity.

**The deploy instant is recorded: `2026-12-11T11:12:48Z`.** It comes from the deploy's own record, never from the read. The reduction reached `main` only in the merge at `2026-12-11T11:07:08Z` (`27b6fe83`), and that merge's CI run (`48770058816`) deployed all three surfaces it touched: `mission-control production` completed at `11:11:30Z`, `tasks app production` at `11:11:35Z`, and `platform production` — the consolidated Fly app that serves the API — at `11:12:48Z`, which is release **`v47`** of `sindustries-platform-production` (`flyctl releases --app sindustries-platform-production --json`). **The API is the last surface to change, and the API is the surface this measurement is about.** The previous image (`v43`–`v46`, `6NKPJR74W8JS`) cannot contain the reduction, because that image was cut before the merge — so this release is the change's first live traffic as well as its last. **The candidate instants floor to the same hour** (`floor_hour(11:11:30Z) = floor_hour(11:12:48Z) = 2026-12-11T11:00:00Z`), so the derived window cannot depend on which surface is read as the last: **the after window is `[2026-12-12T11:00:00Z → 2026-12-13T11:00:00Z]`**, it closes at `2026-12-13T11:00:00Z`, and the read tool refuses it before then. **The change is live, and that was checked on the live route rather than on the artefact:** the production list endpoint answers `200` with the summary payload (`etag: W/"tasks-summary-v1-0-2bfe2fc0ba104119"`; the rows carry no comment threads, approvals, attention owners, dependencies or description), a repeated `If-None-Match` answers `304`, and the deployed board bundle sends `if-none-match` — so the board is on the conditional path, not on the old full-thread poll. **The merge-time counter re-read the record asked for was attempted, and the band is still unavailable:** the counter route answered `HTTP 429` at `2026-12-11T11:38:10Z`, so the §3.3 counter cell stays `UNAVAILABLE` with its evidence (a 429 on the band never touches the window number), and the window read taken in the same call reproduced window A exactly — `3 093 050 220 B`, 24 buckets, `dropped_partial_tail` 0 — which is the witness still being re-derivable until `2026-12-17T08:00:00Z`. Nothing was re-filled: the recorded series block is untouched.

**The after window is DERIVED from the deploy instant, and this block is the one place that says so.** The after window cannot be ruled in advance: it depends on the change's first live traffic, which is not knowable at record time (§3.0 reason 2 — the deploy gap is "not knowable at record time"). It is therefore **derived**: this block carries the **deploy instant** — `null` until the deploy lands — and the derivation (`start_offset_hours: 24`, `length_hours: 24`, `align: "hour"`), so the measured window is `[D + 24 h, D + 48 h]`: the 24 hours that begin 24 h after the deploy, in which **every bucket is wholly post-change** and the deploy itself never falls inside an "after" bucket. The **deploy instant is recorded at deploy time, in this block**, from the deploy's own record, and it is **never taken from the read**: the fill computes the expected window from this block, refuses any read that does not cover exactly it (A's own read included, so before = after can never be recorded), and writes the after row's boundaries cells **from the derivation** — the way the before row's are written from the authority. While `deploy_instant` is `null` the fill **refuses** the after read: the window is not knowable yet, and a window taken from the read that is supposed to check it is the circularity the before row's guard closed. The same instant is the source of §3.3's **deploy gap** cell (the distance from the before-window's close to that instant), so the gap and the window cannot disagree.

**The derivation is stated in the block and ENFORCED by the tool — the block is not a place to re-choose the window.** The three values the derivation is made of are fixed here, in §3.0, §3.1 and §3.3, and the fill refuses any other: the **offset** is `+24 h` and the **length** is `24 h` (a one-hour "24-hour window" is refused), and the **alignment** is `hour`. The alignment is not a convention the operator has to remember: the read tool measures on the hour, so the fill **floors** the recorded instant onto the hour itself (`floor_hour`, never a ceiling — the window stays wholly post-change), and then **asserts** that the derived window's boundaries are on the hour. A `derive` object that states no alignment is refused, and so is one that states an alignment other than `hour`. The recorded instant itself is **never altered**: it stays exactly what the deploy's own record says, and the floored instant is what the **deploy-gap** cell and the derived window both use, so the gap and the window cannot disagree by up to an hour.

**The instant is BOUNDED by the before window's close, so it cannot select the window.** A derivation is only as trustworthy as the one number it is derived from, so the recorded instant is checked against facts the record already holds: the instant must be **strictly after the before-window's close** (a deploy at or before that close means the before window is contaminated and the record is void), the derived window's **start** must be at or after that close — stated independently of the offset, so it survives a changed derivation — and the derived window must be **closed** at read time (a window that has not closed cannot have a read). The before-window's close is read from the before row's own authority (`<!-- ruled-window: before -->`), never from a cell the fill rewrites. Together these close the door the derivation itself opened: an instant mistyped one day early can no longer derive the before window as the after window, and before = after can never be recorded. **The close is measured against on the same grid, and the gap says what it is.** The before-window's close is asserted to be on the hour grid the read tool enforces: a close off the grid makes the deploy gap unmeasurable — the floored instant can fall before the close and the gap goes negative, which is not a distance — so the fill refuses it, and the gap it writes is asserted not to be negative. And because the gap is measured from the FLOORED instant (so the window's start and the gap cannot disagree), the cell states the **exact** distance to the recorded instant as well: the floor understates the true distance by under one hour, and the cell says by how much rather than hiding it inside a rounded lag.

**A refusal is always a refusal, never a crash.** Every instant the tool reads from **outside** itself — the recorded deploy instant, the before-window's close, the read's own window end — is parsed under a guard, so a malformed one is **refused with the tool's own message** (and nothing is written) instead of raising out of the tool as a traceback. The record's contract holds on every path, not only on the ones a control happens to cover: **every refusal asserts the tool's own `REFUSING TO WRITE:` prefix**, never a bare exit code.

**The fallback SET is fixed in the same block, and the fill enforces WHICH fallback, not only that one is declared.** `fallbacks` names the only windows a re-anchor may select, and the `delay_hours` each one owns: the **signed start-to-start shift from the ruled window**, in hours (positive = the fallback is later than A, negative = it is earlier). Tier 1 (`2026-12-11T08:00:00Z → 2026-12-12T08:00:00Z`) owns `+24 h`; tier 2 (B, `2026-12-09T08:00:00Z → 2026-12-10T08:00:00Z`) owns `−24 h`. A declaration naming **any other window** is refused, and a declaration whose `delay_hours` is not the one that window owns is refused — so the fallback cannot be chosen after the fact, and its delay cannot be written by hand. **And the delay is DERIVED, not cross-checked:** the tool holds both windows, so it computes the signed start-to-start shift itself and refuses any delay — in the declaration *or* in the block's fallback entry — that is not that computation, because two hand-written numbers agreeing with each other prove nothing about either (a flipped sign, a window that moved under a delay that stayed, an inflated figure). Without a `fallbacks` list the re-anchor path is **closed** (fail closed): a re-anchor to a window nobody named before the read is not a fallback.

**A wrong-window read is refused, and the named fallback stays usable.** Every assertion the read itself satisfies (24 buckets, first `timeframe_start` = the window start, last `timeframe_end` = the window end, the series sum = the total) is satisfied by **any** self-consistent 24-bucket window, and the count file's window check cannot catch a wrong window either, because the count is taken over the same window as the read — the two are wrong together. The fill therefore compares the read's window against the **ruled** window above and **refuses** (exit 1, nothing written) when they differ. That refusal must not close the one failure path this record plans for (§3.0's named fallback), so a re-anchor to the fallback is **explicitly declared** — in the same `ruled-window` block, as the `reanchor` object: the fallback's `window` (its `from` and `to`), its `delay_hours` and its `confound` (with an optional `declared_at` instant). A declared re-anchor is then accepted, and it is recorded **in the same §3.3 row**: the row's boundaries cell carries the **fallback's** boundaries together with the ruled window it replaced, the delay and the confound, and the row's Window cell says it is **no longer window A**. The fill writes that row's boundaries cell **from the ruled block**, never from the read — the authority governs the cell, not the other way round. An **undeclared** wrong-window read stays refused, and a declaration that names no window, no delay or no confound is refused too. The **after** row's window is **derived**, not ruled in advance: it cannot be ruled, because it depends on the change's first live traffic, which is not knowable at record time. §3.3 therefore carries a `<!-- ruled-window: after -->` block that holds the **deploy instant** (recorded at deploy time) and the derivation (`+24 h`, 24 h long); the fill computes the expected window from that instant, compares the read against it, and writes the after row's boundaries **from the derivation** — so a read that supplies its own window (A's own read, say) is refused, and before = after can never be recorded. **The window's message comes first.** The block's own bucket count is enforced too — but after the window comparison, so a read that is both the wrong window and a different length is refused with the window message, which names the fallback path the operator has to take, rather than with a count mismatch that reads like a short read. A read that covers the ruled window but reports the wrong number of buckets is still refused.

| Window | UTC boundaries | `data_transfer_bytes` | Observed hours | Task writes | Projected monthly bytes |
| --- | --- | --- | --- | --- | --- |
| Before (production) | 2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z | 3 093 050 220 B | 24 | 1 tasks touched (lower bound) — distinct task rows whose last write fell in the window; rows written in the window and written again after it closed are omitted — as-of 2026-12-11T10:28:55Z, +2 h 28 m 55 s after close | 92 791 506 600 B |
| After (production) | _pending_ | _pending_ | _pending_ | _pending — a lower bound, taken at the **same lag after its own window's close** as the before-row's count; if the lags differ, the differing lag is recorded next to the count_ | _pending_ |
| Cumulative counter (named sanity band — not a window, not a differential) | read at 2026-12-11T10:28:48Z (the record read's own `read_at`; the ≈`2026-12-11T09:15Z` the ruling named was +1 h 13 m 48 s earlier than the read that was actually taken — see the paragraph below); its own as-of instant is bracketed in §3.0 and is not the read instant | R0 = 4 226 048 051 (read 2026-12-10T08:06:24Z); read-at-merge = _UNAVAILABLE_ — the counter route answered **HTTP 429** ("rate limit is exceeded") on the record read itself and on four retries (`2026-12-11T10:28:59Z`, `10:29:29Z`, `10:29:55Z`, `10:30:20Z`, `10:30:46Z`); the counter is a named sanity band, so a 429 on it never touches the window number (§3.1) — a merge-time re-read replaces this cell if the route answers | n/a — the counter spans an interval that is not a window | n/a — not a window | n/a — not a window source (§3.0) |

**The record read was taken at `2026-12-11T10:28:48Z`, not at ≈`2026-12-11T09:15Z` — the read landed +1 h 13 m 48 s later, and that moved the write-mix snapshot's lag.** The read's own as-of instant is its `read_at` (`2026-12-11T10:28:48Z`), carried in the read's JSON and quoted in the counter row above. **The window itself is unchanged and un-clamped:** A = `2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z`, 24 buckets, first `timeframe_start` = the window start, last `timeframe_end` = the window end, `dropped_partial_tail` = 0 — so no clamp, no publication lag, **no re-anchor**, and the re-anchor door stayed shut (as §3.1 requires). What the delay changed is the **lag the write-mix count was taken at**: the count was measured at `2026-12-11T10:28:55Z`, **+2 h 28 m 55 s after the window's close** — not the ≈`75 min` the ≈`09:15Z` timing would have given (§3.1 step 4). §3.1 step 4 says the after-window's count is taken at **the lag the before-row actually records if the read slips**, so the after-window's count must be taken at **+2 h 28 m 55 s after the after window's close**; the fill enforces exactly that (it refuses an after-row whose count's lag differs from the before row's, unless the difference is passed explicitly — and then both lags are written next to their counts).

The before-window is the 24-bucket hourly sum over `2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z`, stated with its UTC boundaries and its bucket count. **The per-bucket series is retained alongside the total, not just the total** — A stops being re-readable at `2026-12-17T08:00:00Z` (§3.0), so the ≈`2026-12-11T09:15Z` read is the only surviving witness of it.

**The `Task writes` cell is a measured count with a named source, and it is filled by a script rather than by hand.** The cell counts the **distinct task rows whose last write falls inside the window**, read at read time from the production Tasks API list route — the same route the board reads, with `includeArchived=true` so that an archive (itself a write) is counted rather than hidden. It is a **stated proxy, not an exact per-write count**, and the limits are part of the cell's meaning: the production per-write history (`TaskChangeEvent`) is pruned on a 30-minute retention (`TASKS_API_SSE_RETENTION_MS`, default `1 800 000` ms), so an exact write count for a 24-hour-old window is not recoverable from any durable artefact, and a task written twice inside the window counts once. The count is the input the write-mix normalisation of §3.1 step 4 is read against — the **egress** numbers themselves come from the hourly series, never from this cell. The count is produced by the committed counter `scripts/count_task_writes.py`, which reads the production list route, and the record fill (`scripts/fill_record.py`) **fails closed on it**: no count file, or a count whose window does not match the read's window, means the record is not written at all, so this cell cannot ship pending or hand-typed.

**The `Task writes` cell is a LOWER BOUND, and it says so in the cell (Quinn, PR #1179 comment of `2026-12-10T18:49:47Z`).** The count is a **snapshot taken after the window closed**, and the signal behind it is the task row's own `updatedAt` — a **last-write** stamp that only moves **forward**. A row written inside the window and written again **after** the window closed has its last write **outside** the window, so it **drops out** of the count; a row's membership in `[from, to)` can therefore be **lost but never regained**. The count is consequently a **lower bound** on the number of distinct rows written inside the window, and the omission is **not evenly spread**: it falls hardest on the rows that were active near the window's **close** — exactly the write mix that drives egress — and its size **grows with the lag** between the window's close and the snapshot, because a row written near the close has had more time to be written again before the snapshot was taken. The two limits named above (the 30-minute `TaskChangeEvent` prune, and a task written twice inside the window counting once) are therefore **not the only limits** — this one is part of the cell's meaning too, and it is stated **in the cell**, not only here. A number that can only come out low is otherwise indistinguishable from an exact one.

**The cell carries the snapshot's as-of instant and the lag, and the fill fails closed on both.** The count file carries `measured_at`; the fill reads it, computes the **lag** between the window's close (the window's own `to`) and that instant, and writes **both** into the cell — so a later reader sees *when* the snapshot was taken, not only how many rows it saw. The fill **refuses to write the record at all** if the count file carries no `measured_at`, if the instant cannot be parsed, or if the lag is **negative** (a snapshot taken before the window closed is not a count of that window). The instant and the lag are read from the count file and computed from the read's own window — **never typed**.

**The two write-mix snapshots are taken the same distance from their own windows (like-for-like).** §3.1 step 4's write-mix normalisation compares the before-window's write mix with the after-window's, so the two snapshots must be the same distance from their windows — otherwise the comparison mixes two different distortions, and the **omission** above is one of them, because a longer lag drops more rows. The rule: the after-window's count is taken at **the lag the before-row records** — for A, ≈`75 min` (the read at ≈`2026-12-11T09:15Z` against a window that closed at `2026-12-11T08:00:00Z`), and the after-window's own target is whatever the before-row actually records if the read slips. The fill **enforces** it: filling the after-row **refuses** when the count's lag differs from the before-row's recorded lag, and a differing lag can only be accepted **explicitly** — in which case **both** lags are written next to their counts, because the cell always carries its own lag. Equal lag equalises the **omission** as well as the mix: two snapshots the same distance from their windows drop the same kind of rows.

**Route (a) is the named route: the series is carried by the script's own result.** `scripts/read-neon-egress-window.mjs` collects the series (`collectBuckets()`) and emits it as the `series` field of the result — one array of `{timeframe_start, timeframe_end, public_network_transfer_bytes, private_network_transfer_bytes}`, in the API's own field names, so it can be checked against the raw response. The record read is taken with `--json` and the pasted output below **is** that series: route (b) (a sidecar capture of the raw response) is **not** used, and no later re-read is used as the witness. The series and the number in the row above therefore come from one response by construction.

**The condition as amended (Quinn, PR #1179 comment of `2026-12-10T17:21:18Z`).** Quinn's first condition — "retain A's per-bucket series, not just the total" — was **amended**, after Ash's QA pre-read (`dfb007e3` at 17:16:00Z, corrected `f401d400` at 17:17:07Z`) showed the sanctioned tool could not satisfy it: at `e0242e05` the script collected the series but emitted only `buckets: <count>`, so no series existed in the output to retain. The amended condition accepts **either** named route provided the record says which one is taken; **route (a) is taken here**, and route (b) is not used. The ordering the amendment imposes is recorded with it: the script fix is applied **locally** first, the ≈`09:15Z` read is taken **with the fixed script**, and the script change, the numbers and the series go out in the **same** record commit — so the pushed script reproduces the read exactly. Quinn's other two conditions (the deploy gap measured at deploy time; `first timeframe_start == window start` as a hard gate on the **after**-read too, with the clamp rule applied identically) are met in the artifact and are **not re-opened**. Nothing in the amendment changes the window, the outcome, or the read's timing.

**The addition to the same condition (Quinn, PR #1179 comment of `2026-12-10T17:49:55Z`).** Quinn verified route (a) **in the artifact** rather than accepting it on report: the local commit `d241ab8f` was read directly (`git cat-file -t d241ab8f` → `commit` — worktrees share the object store) and the totals and the series were confirmed to be derived from the **same** `buckets` array (`buckets.reduce(...)` and `buckets.map(...)`), so "the series and the number come from one response by construction" holds **in the code**, which is the property the `2026-12-17T08:00:00Z` expiry depends on. The condition is therefore **satisfied** — **no further amendment** — and the window, the outcome, the named fallback, the `R0 + A` continuity, the bounded confound and the ≈`09:15Z` timing are unchanged; the read is not blocked. Quinn's addition: a JSON array cannot be pasted **inline** into a markdown table cell without breaking the table, and the witness has to stay legible to a reviewer, so the Series row's **Contents** cell **names** the block and the series itself sits as a **fenced JSON block immediately under that row** — the `before-window-series` block below. The block is filled by the record read, not before it; a later pass **reads the record**, it does not re-rule it.

**Each window's series has its own block, and the fill writes one at a time (Ash, QA pre-read `2026-12-10T19:55:50Z`).** §3.3 carries a block for the before window and a block for the after window; each is anchored in the document (`<!-- series-block: <name> -->`) and named by its own series row's Contents cell. The record fill (`scripts/fill_record.py`) writes the series into **the block belonging to the row it is filling** and into no other: the before-window's witness — the one artefact that stops being re-readable at `2026-12-17T08:00:00Z` — is never overwritten by the after-window's read, and the after-window's series is never dropped. The fill **refuses** if the block it is about to write is not the PENDING placeholder, if the other window's block is in the wrong state (the after-window's block must still be PENDING when the before-row is written; the before-window's block must already be filled when the after-row is written), and it **re-reads the written document** to prove the block really carries the series, and that the other block is byte-identical to what it was, before it reports success — so a read whose series was validated and then dropped can no longer be reported as a write.

| Series (the retained witness) | UTC boundaries | Buckets | Contents |
| --- | --- | --- | --- |
| Before-window per-bucket series — route (a), the `series` field of the ≈`2026-12-11T09:15Z` read's JSON output | 2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z | 24 | the fenced JSON block **`before-window-series`** immediately below this table — _pending: the read's `series` field, pasted verbatim at ≈`2026-12-11T09:15Z`_ |
| After-window per-bucket series — route (a), the `series` field of the after-window read's JSON output | _pending — the after window's own UTC boundaries, filled from the after read_ | _pending — the after read's own bucket count_ | the fenced JSON block **`after-window-series`** below the `before-window-series` block — _pending: the after read's `series` field, pasted verbatim at the after read_ |

<!-- series-block: before-window-series -->

```json
[
  {
    "timeframe_start": "2026-12-10T08:00:00Z",
    "timeframe_end": "2026-12-10T09:00:00Z",
    "public_network_transfer_bytes": 85108732,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T09:00:00Z",
    "timeframe_end": "2026-12-10T10:00:00Z",
    "public_network_transfer_bytes": 95610051,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T10:00:00Z",
    "timeframe_end": "2026-12-10T11:00:00Z",
    "public_network_transfer_bytes": 165659915,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T11:00:00Z",
    "timeframe_end": "2026-12-10T12:00:00Z",
    "public_network_transfer_bytes": 93467535,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T12:00:00Z",
    "timeframe_end": "2026-12-10T13:00:00Z",
    "public_network_transfer_bytes": 195105783,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T13:00:00Z",
    "timeframe_end": "2026-12-10T14:00:00Z",
    "public_network_transfer_bytes": 117334639,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T14:00:00Z",
    "timeframe_end": "2026-12-10T15:00:00Z",
    "public_network_transfer_bytes": 80029885,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T15:00:00Z",
    "timeframe_end": "2026-12-10T16:00:00Z",
    "public_network_transfer_bytes": 173380219,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T16:00:00Z",
    "timeframe_end": "2026-12-10T17:00:00Z",
    "public_network_transfer_bytes": 153028037,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T17:00:00Z",
    "timeframe_end": "2026-12-10T18:00:00Z",
    "public_network_transfer_bytes": 147895185,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T18:00:00Z",
    "timeframe_end": "2026-12-10T19:00:00Z",
    "public_network_transfer_bytes": 105367879,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T19:00:00Z",
    "timeframe_end": "2026-12-10T20:00:00Z",
    "public_network_transfer_bytes": 170135628,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T20:00:00Z",
    "timeframe_end": "2026-12-10T21:00:00Z",
    "public_network_transfer_bytes": 76251605,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T21:00:00Z",
    "timeframe_end": "2026-12-10T22:00:00Z",
    "public_network_transfer_bytes": 76573770,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T22:00:00Z",
    "timeframe_end": "2026-12-10T23:00:00Z",
    "public_network_transfer_bytes": 49484600,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-10T23:00:00Z",
    "timeframe_end": "2026-12-11T00:00:00Z",
    "public_network_transfer_bytes": 87349463,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T00:00:00Z",
    "timeframe_end": "2026-12-11T01:00:00Z",
    "public_network_transfer_bytes": 82335095,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T01:00:00Z",
    "timeframe_end": "2026-12-11T02:00:00Z",
    "public_network_transfer_bytes": 78169175,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T02:00:00Z",
    "timeframe_end": "2026-12-11T03:00:00Z",
    "public_network_transfer_bytes": 67687785,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T03:00:00Z",
    "timeframe_end": "2026-12-11T04:00:00Z",
    "public_network_transfer_bytes": 115703922,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T04:00:00Z",
    "timeframe_end": "2026-12-11T05:00:00Z",
    "public_network_transfer_bytes": 345400495,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T05:00:00Z",
    "timeframe_end": "2026-12-11T06:00:00Z",
    "public_network_transfer_bytes": 253789586,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T06:00:00Z",
    "timeframe_end": "2026-12-11T07:00:00Z",
    "public_network_transfer_bytes": 135094692,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-11T07:00:00Z",
    "timeframe_end": "2026-12-11T08:00:00Z",
    "public_network_transfer_bytes": 143086544,
    "private_network_transfer_bytes": 0
  }
]
```

<!-- series-block: after-window-series -->

```json
{
  "status": "PENDING",
  "read_at": "PENDING",
  "note": "Placeholder — the after-window read replaces this block with the `series` field of scripts/read-neon-egress-window.mjs --json output, verbatim (24 objects, route (a)). The after window is the one defined in the `ruled-window: after` block above — 24 hours beginning 24 h after the change's first live traffic — and its series stops being re-readable seven days after its own start (§3.0)."
}
```

The counter row is a **named sanity band**, not a second window and not a differential: it states the instant it was read, and its own as-of instant is bracketed against the published series in §3.0 — the counter's refresh cadence and metering offset are unmodelled, so it is neither projected nor compared as a window.

**The confound is recorded on the success path too, not only on the failure path.** The ruling requires the confound to be recorded when a read *fails*; on the success path it is just as real, so §3.3 carries it as three named cells, each filled at its own time:

| Cell | What it records | Value |
| --- | --- | --- |
| Deploy gap | the wall-clock distance from the before-window's close (the close the before row's own authority records — the ruled close, or the re-anchored window's close if the before row was re-anchored) to the change's first live traffic | _pending — measured at deploy time; not knowable at record time (§3.0 reason 2). Written by the fill from the same floored instant the window is derived from, so the gap and the window cannot disagree; the cell also states the exact distance to the recorded instant, because the floor understates it by up to one hour_ |
| Before→after separation | `deploy gap + 48 h` — the distance between the two windows' midpoints (the after window is the one defined in the `ruled-window: after` block above) | _pending — derived from the deploy gap. Written by the fill, from the same instant_ |
| Confound band | the spread of comparable 24-hour totals in the same series, and the shape difference at matched hours | daily totals **−25.6 % / +29.5 %** around the mid-series figure, max/min ratio **1.7398** across the 23 adjacent 24-bucket windows; matched **closed** hours `08:00Z → 16:00Z` **2.0737×** (`1 005 696 759 B` on 2026-12-10 vs `484 987 074 B` on 2026-12-09) |

A measured reduction is therefore read as a band, never as a point estimate: a level difference between two full 24-hour windows partly cancels, a shape difference does not, and the two windows are separated by the deploy gap plus a further 24 h.

Raw Neon console readings are recorded as aggregate numbers only — no DSNs, no task bodies, no user tokens.

### 3.4 Obligations the after row must carry (window-independent — over the two after-windows named below)

**The three cells below are properties of the traffic, not of the window, so they hold for either of the two after-windows named here, and they are written BEFORE the window choice.** This section names both after-windows by their boundaries rather than by letter, because the letters **A** and **B** are already used in §3.0–§3.1 for the two BEFORE-window candidates and mean the opposite here:

- **the `11:00Z`-close after-window** — `2026-12-12T11:00:00Z → 2026-12-13T11:00:00Z` (the window the capture's pins currently carry);
- **the `15:00Z`-close after-window** — `2026-12-12T15:00:00Z → 2026-12-13T15:00:00Z` (Path B).

They are the duties the §3.3 after row carries; they are not the after row, which stays `_pending` until the capture fills it. The numbers come from the two preserved series reads and the local projection ledger — **no new egress read was taken to write this section** — and the projection method is this record's own: (window bytes ÷ observed hours) × 720 h/month, against the 5.00 GB/month ceiling.

**The set this claim covers.** "Window-independent" here means: independent of *which* of the two after-windows above is ruled — not independent of the window in general. Cell 1's floor is a property of the **overlap** of these two windows, so it holds for either of them and for any other window that contains the same 20 hours. It does **not** hold for a window that contains none of those 20 hours — for example the day-shifted window starting `2026-12-13T11:00:00Z`, whose first four hours (`2026-12-13T11:00Z`–`14:00Z`) are the `15:00Z`-close window's private hours rather than the overlap. Such a window has no floor here and would have to be re-derived on its own series — and for the day-shifted window the three instrument reads fall **inside** it rather than outside, so cell 2's contamination would be carried as a subtraction from that window's own hours. Cells 2 and 3 are properties of the traffic in the named hours and hold for any window that contains those hours.

| # | Obligation | Value | Why the after row must carry it |
| --- | --- | --- | --- |
| 1 | **Verdict floor** | the 20 hourly buckets the `11:00Z`-close after-window (`2026-12-12T11:00:00Z → 2026-12-13T11:00:00Z`) and the `15:00Z`-close after-window (`2026-12-12T15:00:00Z → 2026-12-13T15:00:00Z`) share — `2026-12-12T15:00:00Z` … `2026-12-13T10:00:00Z` inclusive (i.e. `[15:00Z, 11:00Z)`) — **595 567 031 B**, byte-identical in both reads (20/20 buckets) → **21.440 GB/month = 4.288× over** the 5.00 GB/month ceiling | Any unexplained mass can only live in the hours the two windows do NOT share, so the shared hours are the only traffic no attribution question can move. AC1 fails on these 20 hours alone, for either of the two named windows. |
| 2 | **Instrument contamination** | the instrument's own three in-window full-board list reads — 624 rows, `includeArchived=true`, paged to exhaustion — at `2026-12-13T12:44:02Z` (count baseline), `13:08:00Z` (bar check) and `13:28:55Z` (the capture's own count): **≤ 5 555 172 B** over the three reads (**≤ 1 851 724 B per read**; ≤ 5.56 MB decimal, 5.30 MiB) = **0.67 %** of the `15:00Z`-close after-window's 828 493 189 B and **3.13 %** of the 177 728 866 B gap between the two windows. The per-read bound is the `15:00Z`-close window's own hours 11 and 13 (36 716 411 B and 40 419 859 B, same projection composition) less one another, halved because hour 13 holds two of the three reads and hour 11 none. All three reads fall **inside the `15:00Z`-close after-window and outside the `11:00Z`-close after-window**. | The after row's own traffic sits inside the measurement. It must be named and quantified, not silently folded into the row. It is small enough not to carry the verdict, and it is the one asymmetry between the two windows that is not the elapsed-dead difference. |
| 3 | **Spike hour, carried as an attribution gap** | `2026-12-13T12:00Z` = **126 324 661 B** = **71.08 %** of the **177 728 866 B** gap between the two after-windows (the `11:00Z`-close window's 4 private hours 55 197 292 B vs the `15:00Z`-close window's 4 private hours 232 926 158 B); against the same clock hour a day earlier (23 559 023 B) its excess is **102 765 638 B** = **57.82 %** of the gap. **Its cause is not established.** | The after row must not carry an unexplained hour. The hour is real and large, so it is carried as a **bounded attribution gap** with its effect stated — not as an unexplained number inside the row, and not as a reason to discard the row. |

**The band the floor sits in.** Every measured decomposition of the two reads is over the ceiling: shared 20 h (both named windows) **21.440 GB/mo = 4.288× over**; full `15:00Z`-close after-window **24.855 GB/mo = 4.971× over**; full `11:00Z`-close after-window **19.523 GB/mo = 3.905× over**. Nothing measured reaches 5.00 GB/month, so no attribution question about the non-shared hours can flip the verdict — it can only move it inside a band that is entirely on the failing side.

**Why the spike is not the projection queue.** The spike hour has 11 projection runs (the window's most: Ash 1, Quinn 2, Rowan 6, Lox 2) and every duration is normal (Ash 5.8 s, Quinn 15.8–16.0 s, Rowan 22.2–23.7 s, Lox 1.9 s); `omissionCount` is **0 for every run in the entire ledger**, so no run has ever degraded. Two hours with the same run composition read 31.40 MB and 27.42 MB — a ±4 MB floor — so the spike's excess over its own composition (≈ +85 MB) is an order of magnitude above that floor. Board size was flat at 71 tasks and the image boundary shows no step. The cause is **not** the projection queue, **not** a degraded projection, **not** the image and **not** board size.

**Evidence.** Preserved series: the `11:00Z`-close after-window `2026-12-12T11:00:00Z → 2026-12-13T11:00:00Z` (read `2026-12-13T18:29:37Z`, 650 764 323 B) and the `15:00Z`-close after-window (Path B) `2026-12-12T15:00:00Z → 2026-12-13T15:00:00Z` (read `2026-12-13T16:54:39Z`, 828 493 189 B); projection ledger `~/.openclaw/state/task-projection-runs.jsonl`; list-read artefacts `count_baseline_1250.json` (`12:44:02Z`), `bar_check.json` (`13:08:00Z`), `count_after.json` (`13:28:55Z`).

**One fact the row must not hide.** The capture's own projection-admissibility gate refuses the `11:00Z`-close after-window `2026-12-12T11:00:00Z → 2026-12-13T11:00:00Z`: **two of its hours (`2026-12-12T13:00:00Z` and `2026-12-12T14:00:00Z`) have no completed projection pass**, so the run of `2026-12-13T13:28:55Z` refused to write the after row (`projection_admissibility.json`: `admissible: false`, `completedRunCount: 143`, `omissionCountTotal: 0`). Those are also that window's two lowest hours (6 082 454 B and 855 318 B against a 27.1 MB/h mean), so the outage that makes the window inadmissible also flatters its total. The 20 shared hours above are **outside** those two hours, which is why the floor above is unaffected by it. The window the after row uses is the operator's ruling, not this section's.

**What this section does not do.** It does not fill §3.3, choose the window (that decision is the operator's), re-pin anything, or arm the capture. It is additive prose in a section the capture's fingerprint does not cover (the pin covers four content keys and four scalars, none of them in §3.4) and that the capture's own fill does not rewrite (the fill rewrites the §3.3 rows, the series block, the gap row and the separation row), so the fill stays the last write to this document.

---

## 4. AC1 close-out — board-only, real-time (per the 2026-12-14 ruling)

**The ruling this section answers.** Quinn's decision on task `f597a4a3` (`b3807791`, 2026-12-14T00:09:09.572Z) scopes AC1 to **visible Tasks-board traffic only** — agent/API tooling traffic (heartbeats, crons, lobster passes) is explicitly out of scope — and replaces the 24-hour capture with a direct real-time check: measure one board list response's actual payload size post-ETag/summary changes, multiply by the real polling interval, and record that number and the method. The capture job is **not** armed and **not** re-pinned for this task; §3 stays in this document as the historical all-traffic reading and is **superseded for AC1** by this section.

### 4.1 The number and the method (the paragraph of record)

One board list response is `GET /tasks?sort=priority&limit=10000` (`apps/tasks/src/tasksApi.ts` — the `URLSearchParams({ sort: 'priority', limit: '10000' })` query builder, unchanged since the measurement base), and it measures **192 457 bytes** for the 374 non-archived rows on the board as it stood at `2026-12-14T00:20Z`; a poll that carries the cached `if-none-match` and finds the board unchanged is answered **`304` with 0 bytes of body**, and a 60-second sample of 30 such polls produced **28 × `304` (0 B)** and **2 × `200` (192 457 B / 192 363 B)** — the durable list revision advanced twice in that minute, because it is a database counter bumped by statement triggers on the tables a board card is built from. Projecting that measured response against the real poll cadence — **30 s, not 15 s** (`apps/tasks/src/useTasks.js:5` `DEFAULT_REFRESH_INTERVAL_MS = 30000`; `:11` `STREAM_FALLBACK_REFRESH_INTERVAL_MS = 30000`), and **no list polling at all while the SSE stream is live** (`:218-222` — `effectiveRefreshIntervalMs = null` when `streamStatus === 'live'`; the stream is on by default, `:36`) — gives board-list egress of **192 457 B per revision bump per open board client**, so a month is `bumps/hour × 192 457 × visible hours/day × 30`: at the long-run write rate (**2.36 bumps/hour** — the revision counter's **144** advances over the **61.12 h** window that opens when PR #1179's production deploy seeded the counter at `0` (`2026-12-11T11:12:48Z` — the platform-production release `v47` of merge `27b6fe83`, the deploy that carried `20261210110000_add_task_list_revision` and `20261211010000_add_tag_list_revision_trigger`) and closes at the counter read `2026-12-14T00:20Z` that produced the `144` in the ETag) that is **108.8 MB/month at 8 visible hours/day**, **2.2 % of the 5.00 GB/month ceiling** — **and that figure is a floor, not a ceiling**: the `2.36 bumps/hour` window closes at `2026-12-14T00:20Z` — **10 min 48 s before** the card-projection revision triggers' production deploy began, and **14 min 42 s before** it completed: PR #1225 (`18e363c6`, merged `2026-12-14T00:28:16Z`) deployed in CI run `49185210955`'s `platform production / Deploy consolidated platform to Fly.io production` job, which ran **`2026-12-14T00:30:48Z` → `2026-12-14T00:34:42Z`** — so the window contains **none** of the `TaskApproval` / `TaskAttentionOwner` / `TaskDependency` / `TaskComment` bumps those triggers add, and the true long-run rate can only be **higher** than 2.36/hour and the true month only **larger** than 108.8 MB/month. The verdict is unaffected — the break-even is 108 bumps/hour at 8 h/day, ~46× the measured long-run rate — but the counter **has now been re-read** (§4.5) and **it has moved** — 144 → 1398 — so the long-run rate and the 108.8 MB/month figure in this paragraph are **superseded by §4.5**; while a fleet-burst minute (the measured 120 bumps/hour) projects **5.54 GB/month at 8 h/day** and **16.63 GB/month at 24/7**; the break-even is **108 bumps/hour at 8 h/day** and **36 bumps/hour at 24/7**. Mission Control contributes no **recurring** board-list bytes: its 30 s scheduler (`apps/mission-control/src/tabs/useContentScheduler.js:31` `SCHEDULER_POLL_INTERVAL_MS = 30_000`, installed at `:79`) polls `/content-scheduler/items` and `/content-scheduler/today-status` on a **separate service base** (`apps/mission-control/src/contentSchedulerApi.js:20-27` `contentSchedulerApiBaseUrl()` — the base-URL resolver, not the cadence), and its one task read (`fetchAllTasks`, `apps/mission-control/src/tasksApi.js:55-62`) is a mount-time fetch, not a poll: it moves bytes **once per mount** of the **Flow Metrics** tab (`apps/mission-control/src/tabs/FlowMetricsTab.jsx:222`, inside `useEffect(…, [])`) — one full-list read of `/tasks?limit=10000&includeArchived=true&sort=priority` — and not again thereafter. The two tabs are distinct: the content-scheduler tab polls the content-scheduler service; the Tasks read lives in the Flow Metrics tab.

### 4.2 The measurements behind that paragraph

| # | Measurement | Value | How it was taken |
| --- | --- | --- | --- |
| 1 | Board list request | `GET /tasks?sort=priority&limit=10000` | read from the board's own client — the `URLSearchParams({ sort: 'priority', limit: '10000' })` builder in `apps/tasks/src/tasksApi.ts` (unchanged since the measurement base; cited by content, not by line number) |
| 2 | Full body (`200`) | **192 457 B**, 374 rows, 837 ms | production `GET`, `2026-12-14T00:20Z` |
| 3 | Unchanged poll (`304`) | **0 B**, 106 ms | same request with the cached `if-none-match` |
| 4 | Conditional-read sample | 30 polls / 60 s → **28 × `304` (0 B)**, **2 × `200`** (192 457 B, 192 363 B) | production, 2 s apart, revision re-read on every `200` |
| 5 | Long-run bump rate | **2.36 /hour** (144 advances / 61.12 h) — **a floor**: the window `2026-12-11T11:12:48Z → 2026-12-14T00:20Z` closes **before** the card-projection revision triggers' production deploy (`2026-12-14T00:30:48Z` → `00:34:42Z`), so it contains none of their bumps (see §4.1) | revision counter `tasks-summary-v2-144-…`, read at `2026-12-14T00:20Z`; counter seeded at 0 by `prisma/migrations/20261210110000_add_task_list_revision/migration.sql` (and the `Tag` trigger added by `20261211010000_add_tag_list_revision_trigger`), both deployed in PR #1179's platform-production release `v47` at `2026-12-11T11:12:48Z` |
| 6 | Poll cadence | **30 s**; **0** while the stream is live | `apps/tasks/src/useTasks.js:5`, `:11`, `:218-222`, `:36` |
| 7 | Mission Control | 30 s, **separate service**, not the task list | cadence: `apps/mission-control/src/tabs/useContentScheduler.js:31` (installed at `:79`); separate service base: `apps/mission-control/src/contentSchedulerApi.js:20-27` (base-URL resolver) |
| 8 | Break-even vs the ceiling | **108 bumps/hour @ 8 h/day**, **36 @ 24/7** | `5.00e9 ÷ (192 457 × hours/day × 30)` |
| 9 | **Counter re-read** (§4.5) | **1398** at `2026-12-19T12:02:46Z`, against the recorded **144** at `2026-12-14T00:20Z` — **1 254 advances / 131.71 h = 9.52/hour** (4.04x the recorded 2.356/hour); list body **198 274 B / 384 rows** | production `GET /tasks?sort=priority&limit=10000`; the counter is the list revision in the ETag (`_etag.ts:127`, `LIST_ETAG_CONTRACT_VERSION` still `tasks-summary-v2`) |

**Why the revision moves.** The list validator is a durable counter (`TaskListRevision`), bumped by statement-level triggers on `Task`, `TaskTag`, `Tag`, and — since the card-projection migration — on `TaskApproval`, `TaskAttentionOwner`, `TaskDependency` and `TaskComment` (`prisma/migrations/20261214010000_card_projection_revision_triggers/migration.sql`, which records that comment writes "intentionally over-invalidate"). Any write that can change a board card therefore invalidates **every** open board client's list validator, which is why a fleet-active minute re-sends the body at close to the poll rate and why the conditional read saves nothing on a board that is being written to. Because those four tables' triggers only went live in PR #1225's production deploy (`18e363c6`, merged `2026-12-14T00:28:16Z`; CI run `49185210955`, job `platform production / Deploy consolidated platform to Fly.io production`, `2026-12-14T00:30:48Z` → `2026-12-14T00:34:42Z`) — **after** the `2.36 bumps/hour` measurement window closed (`2026-12-14T00:20Z`, 10 min 48 s before that deploy job started) — the measured long-run rate, and therefore §4.1's `108.8 MB/month`, is a **floor**; the counter is to be re-read after the next production deploy. (Floor caveat raised by Quinn on PR #1227; the two instants corrected to the deploy's own record on PR #1229.)

### 4.3 Two corrections to the ruling's inputs

1. **The board's poll cadence is 30 s, not 15 s**, and it is **0** on the shipped default path (the SSE stream is live ⇒ the board does not poll the list at all; the 30 s poll is the fallback used when the stream cannot be established). There is no 15 s interval anywhere in `apps/` (`git grep -E '15_000|15000' -- apps/` returns one unrelated Clerk request timeout).
2. **The Mission Control scheduler is not a board-list poller.** It polls the content-scheduler contract on a separate service base; its `/content-scheduler/*` paths answer `404` on the tasks-api base, and its one task read (`fetchAllTasks`, 306 046 B for 583 rows including archived) is a mount-time fetch — one full-list read per mount of the Flow Metrics tab (`apps/mission-control/src/tabs/FlowMetricsTab.jsx:222`) — rather than a recurring 30 s poll.

### 4.4 What this section does not do

It does not arm or re-pin the capture job, does not fill §3.3, does not choose a window, and does not change any code. It does not claim AC1 — the AC checkbox and the acceptance decision remain Tom's and QA's gate. The SSE stream's own bytes are **not** included in the figure above; this section measures the board **list** response the ruling named, and the stream is a separate transport with its own accounting.

### 4.5 The counter re-read (2026-12-19) — the counter has moved, and §4.1's figure no longer stands as a measurement

§4.1's own instruction — "the counter is to be **re-read after the next production deploy** and this paragraph corrected if it has moved" — is discharged here. **It has moved.**

**The read.** Production `GET /tasks?sort=priority&limit=10000` at `2026-12-19T12:02:46Z`: `200`, **198 274 B**, **384** non-archived rows, ETag `W/"tasks-summary-v2-1398-f10f9947294dd3d4-0cb8b5dcbfc0e555"`. The counter in that validator is the list revision: `services/tasks-api/src/routes/tasks/_etag.ts:127` builds `W/"${LIST_ETAG_CONTRACT_VERSION}-<revision>-<hash>-<hash>"`, and `LIST_ETAG_CONTRACT_VERSION` is still `tasks-summary-v2`. The recorded baseline (§4.2 row 5) was **144** at `2026-12-14T00:20Z`.

**The rate.** **1 254 advances over 131.71 h** (`2026-12-14T00:20:00Z` → `2026-12-19T12:02:46Z`) = **9.52 advances/hour**, against the recorded **2.356/hour** — **4.04x**. The window opens 10 min 48 s before PR #1225's production deploy (`2026-12-14T00:30:48Z` → `00:34:42Z`), so it contains that deploy's `TaskApproval` / `TaskAttentionOwner` / `TaskDependency` / `TaskComment` bumps, which the recorded 61.12 h window did not.

**The bytes.** 198 274 B over 384 rows, against 192 457 B over 374 rows. **The attribution this section first gave for that growth — "it is ten more rows on the board plus the card-projection fields PR #1225's deploy added to every board row" — does not survive arithmetic; §4.6 records the correction.** The three fields PR #1225 added to every board row (`dependencyBlocked`, `attentionOwners`, `workflowGates`) measure **28 459 B across the 384 rows — 74.1 B per row**; the ten extra rows measure about **5 300 B**. Together they predict about **33 800 B** of growth against a **measured** growth of **5 817 B** (198 274 − 192 457), so the attribution as written was short by roughly 28 000 B and cannot stand. The growth is still **not** this task's change — the board's rows and the card-projection fields are the only things in it — but the byte arithmetic that said so was wrong, and §4.6 gives the corrected reading and the one measurement that would settle it.

**The request pattern is unchanged**, verified on `origin/main` rather than assumed: the board still issues `GET /tasks?sort=priority&limit=10000` (`apps/tasks/src/tasksApi.ts` — the `URLSearchParams({ sort: 'priority', limit: '10000' })` builder; `git diff da14bfa8..origin/main -- apps/tasks/src/tasksApi.ts` touches no line of it), the fallback cadence is still **30 s** (`apps/tasks/src/useTasks.js:5,11`), the stream-live gate still suppresses the list poll entirely (`useTasks.js:218-221`), and `LIST_ETAG_CONTRACT_VERSION` is unchanged.

**The arithmetic.** A month is `bumps/hour x bytes x 8 visible hours/day x 30`:

| inputs | monthly figure | against AC6's +/-20% band (87.0-130.6 MB) |
| --- | --- | --- |
| recorded 2.356/h x recorded 192 457 B | **108.8 MB** | inside — §4.1's figure |
| recorded 2.356/h x current 198 274 B | **112.1 MB** | inside |
| measured 9.5208/h x current 198 274 B | **453.0 MB** | **outside — 3.47x the upper bound** |

The band's break-even is **2.74 advances/hour** at 8 h/day.

**The causal probe — and why the measured rate is not a long-run rate.** The counter is bumped by statement triggers on `Task`, `TaskTag`, `Tag`, `TaskApproval`, `TaskAttentionOwner`, `TaskDependency` and `TaskComment` (§4.2's "Why the revision moves"), so it counts **the agent fleet's own task writes**, not only board traffic. One agent task comment was measured against the counter directly: **1398 → 1399**, exactly one advance for one comment, read immediately before and immediately after the write. Two consequences follow. First, **each agent task comment costs every open board client a full list-body re-send** — 198 274 B per client, per comment. Second, the measured 9.52/hour is **an upper bound on a busy week**, not the long-run rate: this chain alone posts a task comment on every pass, and a 2.52-minute sample taken across the read returned **0 advances**, so the advance count is bursty, not steady.

**The verdict this section records.** §4.1's long-run rate, and its "a floor, not a ceiling" framing, **no longer stand as a measurement**: the live counter's advance rate is 4.04x the recorded one, and AC6's band's break-even (2.74/h) sits far below it. This section does **not** record that AC6 fails — the window's write rate is dominated by the fleet's own writes, and the record cannot separate those from board traffic without a window in which the two are separable. **AC6's egress half is therefore not satisfied by the record as it stands**; the open item is a rate measured over such a window, and until one exists §4.1's 108.8 MB figure must be read as §4.5's upper bound, not as the board's monthly egress. **§4.6 adds a second, independent caveat to that figure: the baseline read it rests on does not reconcile with the build that was live at its own stated instant, so §4.1's 108.8 MB and its "a floor, not a ceiling" framing are contingent on a provenance question this document cannot close.**

**What this section does not do.** It does not tick AC6, claim the AC, fill §3.3, or change any code. It does not change the byte figure's derivation or the 8-visible-hours/day assumption, both of which stand.


### 4.6 The baseline's provenance (2026-12-19) — the recorded baseline does not reconcile with the build that was live at its own instant

**The finding.** QA's verification of §4.5 (task comment `b39104df-1eec-4218-9497-ac00e69c64e0`, `2026-12-19T12:17:30Z`) reproduced every figure in §4.5 to the digit — the 198 274 B / 384-row read, the validator contract, the request pattern, the 1 254 advances / 131.71 h / 9.5208 per hour / 4.04x rate, the 453.0 MB projection, the 3.47x and the 2.74 per hour break-even, and the 10 min 48 s window offset — and found **one** defect: §4.5's byte attribution is arithmetically impossible as written. Removing exactly the three fields PR #1225 added to every board row (`dependencyBlocked`, `attentionOwners`, `workflowGates`) and re-serialising in the server's own byte format (the re-encode matches the raw response with delta 0) takes 198 274 B to **169 815 B** — so the three fields cost **28 459 B across 384 rows, 74.1 B per row**. The ten extra rows are worth about **5 300 B**. The two together are about **33 800 B**, against a measured growth of **5 817 B**. §4.5's first form of that sentence has been corrected above; what follows is the reconciliation and the open question.

**What is independently confirmed.** The row count is not the error. The board's own archive history reconstructs the row count at the baseline instant: of the **603** tasks on the board at the `2026-12-19T12:59:06Z` re-read (384 non-archived + 219 archived), **583** were created before `2026-12-14T00:20Z` and **209** of those were archived before it, so the board held **583 − 209 = 374** non-archived rows at the baseline instant — **exactly the recorded figure**. Exactly one of that cohort was archived afterwards, at `2026-12-14T06:14:46.548Z` (`a6b10901…`). The row count is right; the byte count and the stated instant cannot both be right.

**The arithmetic that isolates the contradiction.** Two row shapes are in play. On the **14-key shape** — the shape of build `3653199f`, which the deploy record has live at the baseline instant — a row measures **169 815 ÷ 384 = 442.2 B**. On the **17-key shape** — the three card-projection fields included — a row measures **198 274 ÷ 384 = 516.3 B**.

| reading of the baseline read | bytes 374 rows would weigh | against the recorded **192 457 B** |
| --- | --- | --- |
| read at the stated instant, on the 14-key shape (`3653199f`) | **165 393 B** | the recorded figure is **27 064 B (16.4 %) too large** |
| read after PR #1225's deploy, on the 17-key shape | **193 111 B** | the recorded figure matches to **0.34 %** |

**The archive history does not separate the two readings, but it narrows the candidate instants.** Of the 583 tasks created before the baseline instant, 209 were archived before it, so the board held **374** non-archived rows then — exactly the recorded figure. Exactly one of that cohort was archived afterwards, at `2026-12-14T06:14:46.548Z` (`a6b10901…`), so the count stood at **374** until that instant and stood at **373** from then until `2026-12-14T22:35:13Z`, when `a610bbf9…` was created and left open; nine further tasks were created *and* archived inside the window, so they never counted. A read between the `18e363c6` deploy (`2026-12-14T00:30:45Z`) and that first post-cut archive would therefore have seen **374** rows on the 17-key shape — **193 111 B**, matching the recorded figure to **0.34 %** — and a read in the later 373-row gap would have seen **192 594 B**, matching it to **0.07 %**. Neither window contains the stated instant's 14-key reading, so the byte count and the stated instant still cannot both be right. The recorded figure matches a 17-key reading almost exactly, so it is most likely that the **instant is the wrong field**; but the record does not contain the measurement that would prove it.

**The two consequences, one of which must hold.**

1. **If the read was at the stated instant**, the recorded byte count is overstated by about 27 000 B, the true baseline is about **165 400 B**, and §4.1's month figure moves from **108.8 MB** to about **93.5 MB** (2.356/h × 165 393 B × 8 h × 30 d). AC6's band is anchored on 108.8 MB, so the band itself moves with it (about **74.8–112.2 MB**), the 2.74 per hour break-even becomes about **2.83 per hour**, and the 108 bumps/hour break-even against the 5.00 GB ceiling becomes about **126 bumps/hour**.
2. **If the read was after PR #1225's production deploy**, the byte count is right and the **stated instant is wrong** — and this is the branch this section's own byte arithmetic calls most likely, so **it publishes its own consequences**, not only the other branch's. Two things change at once, and they change in opposite directions from what the branch above implies.

   **The rate depends on the close instant, so the month figure is a range.** The rate is **144 advances over the window length**, and only the close instant moves: the counter was seeded at `0` at `2026-12-11T11:12:48Z` (§4.2 row 5) and the `144` was read at the close. A later close therefore means a **longer** window and a **lower** rate than the recorded 2.356/hour — not a higher one. Recomputed from the same `144`, the same `8 visible hours/day × 30 d` projection and the same two row shapes:

   | candidate close instant | rows × shape | window | rate | month figure | band (×0.8 / ×1.2) |
   | --- | --- | --- | --- | --- | --- |
   | `2026-12-14T00:30:45Z` (the `18e363c6` deploy) | 374 × 17-key (193 111 B) | 61.30 h | 2.349/h | **108.87 MB** | 87.1–130.6 MB |
   | `2026-12-14T00:45:41Z` (the earliest post-deploy comment write QA read) | 374 × 17-key | 61.55 h | 2.340/h | **108.43 MB** | 86.7–130.1 MB |
   | `2026-12-14T06:14:46.548Z` (the cohort's one post-cut archive) | 374 × 17-key | 67.03 h | 2.148/h | **99.56 MB** | 79.6–119.5 MB |
   | `2026-12-14T06:14:46.548Z` | 373 × 17-key (192 594 B) | 67.03 h | 2.148/h | **99.30 MB** | 79.4–119.2 MB |
   | `2026-12-14T22:35:13Z` (`a610bbf9` created and left open) | 373 × 17-key | 83.37 h | 1.727/h | **79.83 MB** | 63.9–95.8 MB |

   The candidate set therefore brackets about **79.8–108.9 MB**, and the published **108.8 MB** sits at the **top** of that bracket: under this branch it is the figure's **upper bound**, not its value. The single figure the branch above offers — **93.5 MB** — is the *less likely* branch's, and it falls **inside** this bracket rather than below it: above the lowest candidate (the `a610bbf9` close, **79.83 MB**) and below the other four (**99.30 / 99.56 / 108.43 / 108.87 MB**). QA's verification reads it the same way from its side — 93.5 MB lies inside the **79.8 to 99.3 MB** span it reports for the 373-row variant. §4.1's 108.8 MB/month is therefore read as this branch's ceiling.

   **The floor argument does not survive this branch, and the rate moves the other way.** The window that produced 144 advances did **not** close before the deploy, so it **did** contain the `TaskApproval` / `TaskAttentionOwner` / `TaskDependency` / `TaskComment` bumps, and 2.356/hour is **not** a floor. QA's verification of this section (task `feb028e2`, comment `e98cdd32-6e82-44e1-9deb-74f7ba8daeb5`, `2026-12-19T13:16:10Z`) read 33 comment writes inside `2026-12-14T00:30:45Z` → `06:14:46.548Z` across a 15-task sample of the 374 that existed at the baseline instant, the earliest at `00:45:41Z` — so for any close instant at or after `00:45:41Z` the counter's `144` **provably includes at least one `TaskComment` bump**, and the floor argument fails, not merely its proof. The sample's own limit is recorded there and stands: 15 tasks of 374, so `00:45:41Z` is a **lower bound** on the earliest post-deploy comment, not a board-wide earliest; what it proves is that writes occurred across that span. Under this branch the measured rate is therefore **lower** than the recorded 2.356/hour — the window is longer — which brings the month figure **up towards** the published 108.8 MB at the two nearest closes (**108.87 / 108.43 MB**), up to **99.56 / 99.30 MB** at the two `06:14:46.548Z` closes, and **down** to **79.83 MB** at the `a610bbf9` close — the furthest of the five from 108.8 MB, and below the less-likely branch's 93.5 MB. §4.5's 4.04x comparison would then be measuring a moved window boundary rather than a changed rate.

   **A second, independent byte observation.** §4.2 row 4's conditional-read sample records a second `200` in the same minute at **192 363 B** — 748 B (0.39 %) from the 374-row 17-key prediction of 193 111 B — so the byte evidence for this branch is **two** independent observations in the same minute, not one.

   **What this branch does not move.** The band and the break-even derived from §4.1's figure (the 2.74 per hour break-even in §4.5) are anchored on that figure and therefore **inherit the bracket above**; their re-anchored values under this branch are not computed here, and the band rule that produces them is not restated. The "provisional" standing of §4.1's 108.8 MB/month, its band and its 2.74 per hour break-even is unchanged by this correction — it is now provisional over a **range**, not over a single figure. Its "a floor, not a ceiling" framing is **not** unchanged: it **fails under this branch**, because the window contains the `TaskComment` bumps and the true month may be **smaller** than 108.8 MB (the bracket's low end is 79.83 MB) — the framing is precisely what this branch removes. The framing's own argument survives **only under the branch above**, whose window closed before the deploy and so excluded those bumps; §4.5 retires it separately and on another ground, because the counter has moved.

**Why the record cannot settle it.** The baseline read recorded no build identity. The service exposes its deployed commit SHA only on its own `/health` route (`services/tasks-api/src/app.ts:95` — the route; its `version` property at `:101`, `version: process.env.GIT_COMMIT_SHA ?? null`, set at deploy time from `GIT_COMMIT_SHA`); the list response itself carries no version, and `/health` was not called at baseline time. The route works today and would have named the build at read time — production answers `/health` with `version` `1b7b737d77369451ef1c85b6cd7da53cca206182` — but it cannot be applied retroactively to a read taken five days ago. The deploy record bounds the build at the stated instant (`d6f41d5e` at `2026-12-13T13:38:45Z`, `3653199f` at `2026-12-13T16:34:43Z`, `18e363c6` at `2026-12-14T00:30:45Z`) and cannot date the read.

**What would settle it.** A board-list read taken against a **named** build — the read and its `/health` version captured together, as §4.5's own read should have been — against which the baseline's shape can be determined. Failing that, a ruling on which of the two readings above holds. Until one exists, §4.1's 108.8 MB/month, the band derived from it, the 2.74 per hour break-even and the "a floor, not a ceiling" framing are **provisional**.

**What this section does not change.** The counter arithmetic is untouched by this finding and stands: **1 254 advances over 131.71 h = 9.5208 per hour, 4.04x** the recorded 2.356/hour, **453.0 MB/month** at 8 visible hours/day, outside AC6's band, with the break-even at 2.74 per hour against the band as currently anchored — all of which are independent of the baseline's byte count. The causal probe stands too: one agent task comment moved the counter by exactly one (1398 → 1399), so the measured rate is an upper bound on a busy week, not a long-run rate. This section does **not** tick AC6, does **not** post a verdict, and does **not** change §4.5's finding that **AC6's egress half is not satisfied by the record as it stands** — it adds a second reason the record is not yet sufficient.

### 4.7 The two rates are separable per advance — and the first window read with that method (2026-12-19)

> **Corrected by §4.8.** QA pass 233 (2026-12-19) found two defects in this section's *method* — a misnamed bucket that admits agent traffic, and a subtraction in mismatched units — and Quinn's review of PR #1269 (2026-12-19) added a third: the rows term cannot see a `Task` statement whose row the list does not return. QA pass 234 (2026-12-19) added a fourth: the second refusal condition — no row was written twice — cannot be established from the rows that moved. QA pass 235 (2026-12-19) added a fifth: the advance-equals-rows-term case that the fourth's fix licensed rests on a bound the reads cannot establish, so **the rows-term-0 case is the only one that survives**. The measured figures below are unaffected; **five** of this section's *claims* do not stand. Read §4.8 with this section, and treat §4.8's corrected method as the one on the record.

**What §4.5 said it could not do.** §4.5: *"the window's write rate is dominated by the fleet's own writes, and the record cannot separate fleet writes from board traffic without a window in which the two are separable."* This section records a way to separate them that does **not** depend on finding such a window, and the first window read with it.

**The method.** The board's own list response carries each task row's `updatedAt`. A `Task`-table write moves it (Prisma's `@updatedAt` — `services/tasks-api/prisma/schema.prisma:39`); a write to any of the other tables the revision counter is triggered on does **not**. The counter is bumped by statement triggers on `Task`, `TaskTag` and `Tag` (`services/tasks-api/prisma/migrations/20261210110000_add_task_list_revision/migration.sql`, `20261211010000_add_tag_list_revision_trigger/migration.sql`) and on `TaskApproval`, `TaskAttentionOwner`, `TaskComment` and `TaskDependency` (`20261214010000_card_projection_revision_triggers/migration.sql`). So over any window:

- **board-traffic writes** = the number of rows whose `updatedAt` falls inside the window — any `Task`-table write leaves one, and a row written twice still leaves one, so this is a count of *rows written*, not of writes;
- **non-`Task` writes** = the counter's advance minus that count.

Both halves come from reads of the same endpoint: the body carries the rows *and* the counter.

**The evidence that a comment does not move the row.** `feb028e2`'s row reads `updatedAt 2026-12-17T20:52:31.657Z` although **four** comments were added to that task after that instant — `13:35:12.079Z`, `14:00:10.279Z` and `15:03:33.035Z` (Rowan) and `15:13:57.687Z` (Ash). `3ce7d26e`'s row reads `updatedAt 2026-12-19T14:47:50.191Z` although Rowan's merge-confirmation comment on that task landed at about `16:05Z` the same day. §4.5's causal probe already measures the other half of the pair: **one agent task comment moves the counter by exactly one** (`1398 → 1399`).

**The first attributable window.** Two reads of the board list against the **same** deployed build (`/health` reports `version 1b7b737d77369451ef1c85b6cd7da53cca206182` at both):

| read at | status | body | rows | counter | build |
| --- | --- | --- | --- | --- | --- |
| `2026-12-19T16:35:25Z` | 200 | 198 274 B | 384 | **1417** | `1b7b737d` |
| `2026-12-19T17:28:59Z` | 200 | 198 274 B | 384 | **1424** | `1b7b737d` |

- **counter advance: 7** over **0.8928 h** → **7.84 advances/hour**;
- **rows whose `updatedAt` falls inside the window: 0** — the board's most recent row write of any kind is `2026-12-19T14:47:50.191Z`, **2.685 h** before the closing read;
- **so: 7 advances, 0 board-traffic writes.** Every advance in this window is a non-`Task`-table write — comments, approvals, attention owners, tags or dependencies — which is the agent fleet's own traffic. The board-traffic advance rate over the window is **0.00/hour**; the fleet-caused rate is **7.84/hour**.

**The body did not change.** Both reads return **198 274 B over 384 rows**: the fleet's seven writes cost every open board client a full body re-send and changed nothing in the body. (The list validator's two hash components are **not** a body digest — `_etag.ts:127` builds `W/"<contract>-<revision>-<policy-hash>-<query-hash>"` — so their being unchanged proves the policy hash and the query hash are unchanged. The body is unchanged because no `Task` row changed, which is what the `updatedAt` column says.)

**What this does to AC6.** It does **not** close AC6's egress half, and it says so plainly.

1. The window's board-traffic rate is **0.00/hour**, which projects to **0 MB/month** — *below* the ±20 % band (87.0–130.6 MB on the published figure; 63.9–95.8 MB at the low end of §4.6's bracket). A zero is not a measurement of the board's monthly egress; it is a measurement of an **idle** board. The window is **not** representative of board use, so it cannot be the window AC6 asks for.
2. What it does establish is that **the two rates are separable per advance, not only per window.** §4.5's blocker — "the record cannot separate fleet writes from board traffic" — is discharged as a *method*: any future window, busy or idle, can be split into its two components with two reads.
3. It confirms §4.5's own reading of its number. In a window containing seven fleet writes and zero board writes, **100 %** of the advances were fleet-caused. The **453.0 MB/month** figure is confirmed as an artefact of fleet write traffic rather than board traffic, and remains an upper bound rather than the board's egress.
4. It sharpens what the long-run rate the band is anchored on actually is. The **2.356/hour** figure the band is anchored on was measured over windows that (per QA's pass-228 evidence, §4.6) **provably include fleet `TaskComment` bumps** — so it is a **mixture** rate, and §4.6's bracket (79.8–108.9 MB) is a bracket over **mixture** rates, not over board-traffic rates. The board-traffic-only rate is **not measured at all** yet, and it is the number AC6 asks for.

**The honest open item — unchanged in substance, now with a method.** AC6's egress half needs a **closed window that contains board traffic**: a window in which at least one row's `updatedAt` moves, so that the board-traffic advance rate can be read directly and projected. Such a window is a property of when the board is used; it cannot be manufactured, and an idle window cannot stand in for it. **The method is now in place; the window is not.**

**One caveat on the separation.** A board-side *tag* or *dependency* edit writes `TaskTag` / `TaskDependency` and bumps the counter without moving a `Task` row's `updatedAt`, so such an edit lands in the non-`Task` bucket and is counted here as fleet traffic. No such edit occurred in this window — the board's row writes and the fleet's writes are the only candidates for the seven advances, and no `Task` row moved — but the method would misclassify a tag edit if one occurred.

**Reproduce.**

```bash
BASE=https://tasks-api.sindustries.co.nz/api/v1
AUTH="Authorization: Bearer $ROWAN_TASKS_API_APPROVAL_TOKEN"

# 1. Name the build the read is taken against. A read without it is not reproducible.
curl -s https://tasks-api.sindustries.co.nz/health | jq -r .version
#    -> 1b7b737d77369451ef1c85b6cd7da53cca206182

# 2. The board list: body size, rows, and the revision counter (component 2 of the validator).
curl -s -D /tmp/h.txt -o /tmp/board.json -H "$AUTH" "$BASE/tasks?sort=priority&limit=10000"
awk '/^etag:/ {print $2}' /tmp/h.txt | tr -d '\r'
#    -> W/"tasks-summary-v2-<revision>-<policy-hash>-<query-hash>"
wc -c < /tmp/board.json

# 3. The board-traffic half: every row's last write, newest first. The newest
#    updatedAt is the board's most recent row write; nothing above it means no
#    Task-table write since.
jq -r '.data[] | [.updatedAt, .id] | @tsv' /tmp/board.json | sort -r | head -5

# 4. Repeat 2 and 3 at the window's close. The counter's advance over the window
#    minus the number of rows whose updatedAt moved inside it is the non-Task
#    write count (comments, approvals, attention owners, tags, dependencies).
#    UPPER BOUND ONLY — see §4.8 Defect 4 and Defect 5: do not split unless
#    the rows term is 0.
```

**What this section does not do.** It does not tick AC6, does not post a verdict, and does not change §4.5's or §4.6's arithmetic or any byte or rate figure already published. It records a method and one window read with it.

### 4.8 Five defects in §4.7's method, and the corrected method (2026-12-19)

Defects 1 and 2 were found by QA pass 233 (comment `7daf4768-2c54-4b41-9451-d326cb3329f2` on task `feb028e2`, `2026-12-19T18:17:41Z`); Defect 3 was found by Quinn's review of PR #1269 (`2026-12-19T18:50:39Z`); Defect 4 was found by QA pass 234 (`2026-12-19T19:15:04Z`), after PR #1269 merged; Defect 5 was found by QA pass 235 (comment `5e2a8c5e-5aea-4b8f-be45-ec5a97a4a044`, `2026-12-19T20:18:21Z`), after PR #1270 merged. All five are in the **method**, not in the arithmetic. Every claim below was re-verified against `main` at `d1836819c41a4c2ba13a6604297cc9f7dbd50f58` (Defects 1–3), at `d71d1eea28384fae5f27abc8f43e183a03c080bd` (Defect 4) and at `f761e2331052b583039a942a2dd9c56bd1000057` (Defect 5) before this section was written.

#### Defect 1 — the section separates by *table*, but the two categories it must separate are separated by *cause*, and the scope ruling puts agent traffic out of scope

- **The ruling binds the number.** §4 opens with the ruling it answers: Quinn's decision on task `f597a4a3` scopes the measurement to **visible Tasks-board traffic only**, with agent and API tooling traffic — heartbeats, crons, lobster passes — explicitly out of scope. AC6's band is anchored on the number that ruling produced, so the scope binds what AC6's number may count.
- **§4.7's bucket admits the excluded traffic.** §4.7 defines "board-traffic writes" as the number of rows whose `updatedAt` falls inside the window. Agent traffic writes `Task` rows. A `Task`-row write by the fleet therefore lands in the bucket §4.7 calls board traffic — which the ruling excludes.
- **The board's own most recent row write is the evidence.** `3ce7d26e`'s row reads `updatedAt 2026-12-19T14:47:50.191Z` while its `statusChangedAt` is still `2026-12-17T20:53:17.471Z`, so it was not a status change. It cannot be a comment, approval, attention-owner or dependency write: those sit on other tables and provably do not move a row — `feb028e2`'s row still reads `2026-12-17T20:52:31.657Z` after four later comments. The only board activity within 300 ms of the write is the delivering agent's own marker comment on that same task (`14:47:50.475Z`, 284 ms later). The API exposes no read of the change events that record the actor, so the attribution can be **bounded** but not **named**.
- **"It cannot be manufactured" is wrong.** One agent edit to any task row manufactures a row write; if that write falls inside the measured window, §4.7 reads it as board traffic, and the board-traffic rate is then **agent traffic wearing the board's name**. §4.7's caveat records only the inverse misclassification — a tag or dependency edit bumps the counter without moving a row, so it lands in the non-`Task` bucket and is counted as fleet traffic — and the **mirror entry was missing**.
- **Fix.** Name the bucket for what it measures: **`Task`-table row writes**, not board traffic, until an actor dimension exists. The database already holds one: `TaskChangeEvent` records `taskId`, `kind`, `actor`, `changedAt` (`services/tasks-api/prisma/schema.prisma:295-303`); `recordTaskChange` writes the actor (`services/tasks-api/src/lib/changeCursor.ts:67-77`) and `readAfter` returns it (`changeCursor.ts:145-158`). **No route exposes it for measurement** — the change cursor's reads serve the SSE hub, and the SSE wire payload carries `taskId`, `kind`, `seq` and an optional `changedAt` (`services/tasks-api/src/lib/sseConnection.ts:38-44`), but **not `actor`**. Exposing it is the capability extension, and it is what makes the cause-level split possible.

#### Defect 2 — the two terms of the subtraction are in different units: rows against statements

- **The counter counts statements.** Every revision trigger is statement-level. `services/tasks-api/prisma/migrations/20261210110000_add_task_list_revision/migration.sql` creates them as `AFTER INSERT OR UPDATE OR DELETE ON "Task" FOR EACH STATEMENT`, and its own comment says *"STATEMENT-level triggers call it once per statement, not once per row, so a bulk update costs a single revision write."* The same holds for `TaskTag`/`Tag` (`20261211010000_add_tag_list_revision_trigger/migration.sql`) and for `TaskApproval`, `TaskAttentionOwner`, `TaskDependency` and `TaskComment` (`20261214010000_card_projection_revision_triggers/migration.sql`) — all `FOR EACH STATEMENT`.
- **The other term counts rows.** §4.7's own definition — "a row written twice still leaves one" — is a count of *rows*, not of writes.
- **So the subtraction is a statement count minus a row count**, and the row count is always at least the number of `Task` statements. Two consequences:
  1. A row written by two `Task` statements inside the window contributes **2** to the counter and **1** to the rows term. One `Task` write is filed as non-`Task` traffic, and the `Task`-write term undercounts.
  2. A single statement touching N rows contributes **1** to the counter and **N** to the rows term, so the subtraction can go **negative**. This is not reachable through the shipped API for the `Task` table today (`git grep updateMany -- services/tasks-api/src` finds nothing at `main`), but the trigger is written for it, and §4.7's claim that "any future window, busy or idle, can be split into its two components with two reads" asserts a generality the arithmetic does not have.
- **The error is not neutral.** Repeat writes are what a busy board window contains, and the shortfall **overstates** non-`Task` traffic and **understates** `Task`-row writes — both push the reading towards "no board traffic", which is exactly what keeps AC6 open.
- **One agent action can be several statements.** The task PATCH route replaces a task's tags with a delete and a create (`services/tasks-api/src/routes/tasks.ts:1152-1160`), so one PATCH that also updates the task advances the counter **three** times for one agent action. That is the **smallest** PATCH that writes more than one table: the same route also replaces dependencies (`tasks.ts:1162-1169`), replaces attention owners (`tasks.ts:1172-1186`) and can write a comment (`tasks.ts:1142-1150`), so a full PATCH can advance the counter **eight or more** times for one agent action.
- **Fix.** The decomposition is exact only when every `Task` statement touches exactly one row **and** no row is written twice inside the window. **Assert both in the window and refuse to split if either fails**, or count statements rather than rows. (Defect 3 below adds a **third** condition, because "the rows that moved" cannot see a statement that touched no listed row at all.)

#### Defect 3 — the rows term cannot see a `Task` statement whose row the list does not return

Found by Quinn's review of PR #1269 (2026-12-19, `CHANGES_REQUESTED`). Like Defects 1 and 2 it is in the **method**: the refusal conditions are checked against "the rows that moved", and a statement can touch **zero** listed rows.

- **The list excludes archived rows.** The board list filters them out by default: `...(includeArchived === 'true' ? {} : { archivedAt: null })` (`services/tasks-api/src/routes/tasks.ts:359`).
- **The counter's `Task` trigger has no `WHEN` clause.** `task_list_revision_bump()` (`services/tasks-api/prisma/migrations/20261210110000_add_task_list_revision/migration.sql:43-51`) fires on **every** `Task` statement, so an archive advances the counter exactly like any other `Task` write.
- **An archive is a `Task`-table statement.** `DELETE /tasks/:id` runs `tx.task.update({ where: { id }, data: { archivedAt: new Date() } })` (`tasks.ts:1299-1302`) — one `Task` UPDATE, so the counter advances by one and `Task.updatedAt` moves with it — but the row leaves the list, so the rows term does not move. The API's **only** write to `archivedAt` is this one (`git grep -n "archivedAt" -- services/tasks-api/src/routes/tasks.ts` → `tasks.ts:1301` is the sole `data:` write), and there is **no un-archive route**, so an archived row never returns to the default list.
- **The list is also bounded by `limit`** (`take: limit + 1`, `tasks.ts:483`), so a `Task` statement touching a row beyond the limit is invisible to the rows term too.
- **Consequences.**
  1. **The refusal conditions are incomplete.** "Every `Task` statement touched exactly one row" is not checkable from "the rows that moved", because a statement can touch **zero** listed rows. The corrected method needs a third condition: *no `Task` statement touched a row the list does not return*.
  2. **"2 non-`Task` statements" (the fourth read) and "every advance was a non-`Task`-table statement" are not established by the two reads alone.** Two advances with no listed row moved are consistent with two non-`Task` statements **and** with two `Task` statements on archived rows. Archiving is a routine fleet action, and the archive's actor **is** already written: `recordTaskChange(tx, { taskId: id, kind: 'archived', actor: req.user.actor })` (`tasks.ts:1304-1308`).
  3. **§4.7's "7 advances" window has the identical blind spot**, so it is corrected here rather than left standing on an unestablished cause.
- **The blind spot is closable by measurement.** The list payload already carries `archivedAt` on every row, and `includeArchived=true` returns the archived rows as well, so the third condition is **checkable** with one additional read: read the archived set and confirm that no archived row's `archivedAt` falls inside the window, and confirm the row count is below `limit` (no truncation). The record of that scan is below.

#### Defect 4 — the second refusal condition cannot be established from the data the method collects

Found by QA pass 234 (comment `2026-12-19T19:15:04Z` on task `feb028e2`), after PR #1269 merged. Like Defects 1–3 it is in the **method**, not in the arithmetic: no published figure changes, and both published windows survive intact.

- **The claim that fails.** This section's corrected method states that the split is valid only if, inside the window, *every `Task` statement touched exactly one row*, *no row was written twice*, and *no `Task` statement touched a row the list does not return* — and then says that "the first two conditions are checkable from the rows that moved". That is true of the **first** condition and **false of the second**.
- **A repeat write is invisible to the rows term.** A row written twice inside the window leaves exactly **one** row in the list response, so the rows term counts it once and the second write leaves no trace in any read the list route supports. It contributes **2** to the counter's advance and **1** to the rows term.
- **The error runs the way Defect 2 already named, and it is the direction that looks safe.** A repeat write can never drive the subtraction negative — it drives it the **other way**: it files a `Task`-row write as non-`Task` traffic and **undercounts** the `Task`-row term. The reported non-`Task` count is therefore an **upper bound** on the non-`Task` statements, never an estimate of them.
- **So the method licensed a split on a condition it could not verify.** "No row was written twice" is not checkable from the rows that moved, so the guardrail asserted it instead of establishing it — and the assertion can be false while every published check passes.
- **The two published windows are unaffected, and the surviving derivation is sound.** In both windows the rows term is **0**, so condition 2 is **vacuous** there: no listed row moved at all, so nothing could have been written twice. With the archival scan's 0 archives inside each window, no `Task` statement touched an unlisted row either; and because a `Task` UPDATE always moves the row's `updatedAt`, no `Task` statement touched a listed row. So the `Task` statement count is **0**, and the whole advance — **7** in window 1, **2** in window 2 — was non-`Task` statements. That is a **derivation, not an assumption**, and it holds.
- **The general case does not.** The split is establishable only in the two degenerate cases the record already contains: the rows term is **0**, or the advance **equals** the rows term — then the `Task` statement count is bounded below by the rows term and above by the advance, so it equals the rows term, which means no repeat write occurred and the non-`Task` count is 0. For any window whose rows term lies strictly between 0 and the advance, a repeat write is invisible and the split must be **refused** — and the section did not say so. **The second of those two cases is withdrawn by Defect 5 below**: the `Task` statement count is not bounded below by the rows term, so only the rows-term-0 case is unconditional.
- **The observation that makes it live.** Pass 234 read the board at `2026-12-19T19:15Z` and found the newest row write of any kind to be `2026-12-19T18:54:41.943Z`, on task `3ce7d26e`, whose `statusChangedAt` is `2026-12-19T18:54:38.551Z` — the task-lobster's `doing → acceptance` reconciliation. That is the **first `Task`-table row write in four hours**, it is **agent** traffic, and the next window containing it has a rows term of **1** — a window in which the split cannot be made. (§4.7's fourth-read line "the newest row write of any kind is still `2026-12-19T14:47:50.191Z`" was true at its closing read at `18:28:48Z`; the board has since moved, and that movement is the evidence.)
- **Fix (bounded, no new measurement).** State the split as valid **only** where the rows term is **0** or the advance **equals** the rows term, and **refuse every other window**; or count the non-`Task` statements directly from the detail routes — a comment, an approval, an attention owner and a dependency are one statement each — and compare that count with the **advance** instead of with the rows; or expose the actor and statement dimension, the capability extension this section already names as the only thing that settles the cause. The first is what this section now says. **The first option over-reaches: its second case is withdrawn by Defect 5 below.**

#### Defect 5 — the advance-equals-rows-term case that Defect 4's fix licensed rests on a bound the reads cannot establish

Found by QA pass 235 (comment `5e2a8c5e-5aea-4b8f-be45-ec5a97a4a044`, `2026-12-19T20:18:21Z`), after PR #1270 merged. Like Defects 1–4 it is in the **method**, not in the arithmetic: no published figure changes, and both published windows survive intact.

- **The claim that fails.** Defect 4's fix licenses the split where the advance **equals** the rows term, deriving it as: the `Task` statement count is bounded below by the rows term and above by the advance, so it equals the rows term, so no repeat write occurred and the non-`Task` count is 0.
- **The lower bound is not a fact about the reads — it is condition 1 in arithmetic clothes.** Condition 1 is "every `Task` statement touched exactly one row". A statement that touches **several** rows adds several rows to the rows term and **one** to the advance, so the rows term is **not** a lower bound on the `Task` statement count — with a multi-row statement the rows term can exceed it. The reads give the rows term and the advance and nothing else; the number of `Task` statements is not among them.
- **The symptom that would have caught it cannot fire.** Defect 2 named the symptom: a multi-row statement drives the subtraction negative. In this degenerate case the subtraction is **0 by construction** (`advance == rows term`), so the symptom never appears and the premise cannot be established from anything the method collects.
- **Counterexample.** One `Task` statement touching **two** listed rows plus one non-`Task` statement (a comment) gives advance **2** and rows term **2** — a window this section licensed — while the truth is one `Task` statement and one non-`Task` statement. The section would report the non-`Task` count as **0** when it was **1**.
- **The error direction is the opposite of Defect 4's, and it is the direction that pushes AC6 towards closing.** Defect 4's error **overstates** non-`Task` traffic (the reported count is an upper bound); this one **understates** it, so a window that contains agent traffic reads as pure board traffic.
- **Reachability is generality, not today.** No production route writes `Task` rows in bulk — `git grep updateMany -- services/tasks-api/src` finds nothing on the `Task` table (the `deleteMany` calls there are on `TaskTag`, `TaskDependency`, `TaskAttentionOwner` and `TaskChangeEvent`), and the archive route is a single-row `UPDATE` — and the AC1 egress measurement script refuses production by design, because it ignores the ambient `DATABASE_URL` on purpose (`services/tasks-api/scripts/measure-list-egress.mjs:32`, `:67`). The bulk-update shape is nevertheless real in this repository: `services/tasks-api/test/task-list-revision.integration.test.ts:178` asserts that a bulk update advances the list revision **once, not once per row** — exactly the shape that breaks the bound — and the revision trigger is statement-level, `AFTER INSERT OR UPDATE OR DELETE ON "Task" FOR EACH STATEMENT`.
- **Fix (bounded, no new measurement).** Keep **only** the rows-term-0 case, whose derivation is unconditional — no listed row moved means no `Task` statement touched a listed row, because a `Task` UPDATE always moves the row's `updatedAt`, and with the archival scan showing no archive inside the window, no `Task` statement touched an unlisted row either — and **refuse every window whose rows term is not 0**, including the advance-equals-rows-term case. If a second case is ever wanted, count the non-`Task` statements directly from the detail routes (a comment, an approval, an attention owner and a dependency are one statement each) and compare that count with the **advance**; that is this section's own second option and it decides both cases without any bound.
- **The third refusal condition rests on a premise the reads do not establish, and the premise is named here.** Condition 3 — no `Task` statement touched a row the list does not return — is checkable for the **archive** path, because the archival scan covers it. A **hard delete** would also be a `Task` statement touching a row the list does not return, with no `archivedAt` trace for the scan to see, so the condition's satisfaction rests on the **no-hard-delete premise** — a code-reading fact (no route deletes a `Task` row: `git grep "task.delete(" -- services/tasks-api/src` finds nothing, and the repository's own scripts and tests use `deleteMany` against a local or test database), not a measurement. Naming the premise closes that blind spot at the source, the way Defect 3 closed it for the archive path.
- **Both published windows are unaffected.** The rows term is **0** in each, so the withdrawn case never applied to them; the derivation that carries them — 0 rows moved, 0 archives inside the window, a `Task` UPDATE always moves `updatedAt` ⇒ the `Task` statement count is 0 ⇒ the whole advance (**7** in window 1, **2** in window 2) was non-`Task` statements — is unchanged by this correction.

#### What changes in the published figures, and what does not

The measured numbers stand — body size, row count, counter values, the advance of 7 over 0.8928 h, and the 0 row writes are unaffected, and QA re-measured every one of them on an independent instrument. **Five claims do not stand:**

1. **"non-`Task` writes = the counter's advance minus that count"** — the subtraction is unit-mismatched; the result is not a count of writes.
2. **"7 advances, 0 board-traffic writes … the fleet-caused rate is 7.84/hour"** and **"100 % of the advances were fleet-caused"** — every advance was a non-`Task`-table **statement**, which is either agent traffic or a board-side tag/dependency edit. The window does not separate them, and §4.7's own caveat says so. "Fleet-caused" is **not established** by this window.
3. **"it cannot be manufactured"** — it can. An agent edit to any task row manufactures a row write, which is precisely the misclassification in Defect 1.
4. **"2 non-`Task` statements" (the fourth read) and "every advance was a non-`Task`-table statement"** — these are **not established by the two reads alone** (Defect 3): a `Task` statement on an archived row advances the counter without moving any listed row. The archival scan below closes the blind spot for both published windows and the claim is **recoverable** — but it was not established by the two reads as published.
5. **"the first two conditions are checkable from the rows that moved"** — the second one is not (Defect 4): a row written twice inside the window leaves exactly one row, so the repeat write is invisible to the rows term, and the reported non-`Task` count is an **upper bound** rather than an estimate. The split is therefore establishable only where the rows term is **0** — Defect 5 withdrew the second case this section had licensed.

#### The corrected method

Read the board list twice against the same build, with the **same request parameters** on both sides. Hold `limit` fixed: the validator's query hash hashes it and the response echoes it, so a changed `limit` changes both the ETag and the body bytes **without the board changing**.

- **rows touched** = the number of rows **in the list response** whose `updatedAt` falls inside the window — a count of **rows**, not of writes, and a count of the rows the list returns: **non-archived, within `limit`**.
- **`Task`-table statements** = not directly observable from the list route. The counter's advance is a statement count across **all** triggered tables.
- Therefore the two are **not subtractable**. The split is valid only if, inside the window, **every `Task` statement touched exactly one row, no row was written twice, and no `Task` statement touched a row the list does not return.** The **first** condition is checkable from the rows that moved and the **third** from the **archival scan** below; the **second is not checkable from any read the list route supports** (Defect 4), because a row written twice leaves one row and the repeat write leaves no trace. **The split must be refused if any of the three fails — and in the general case it must be refused even when all three hold.** Concretely: **the split is establishable only where the rows term is 0** — 0 rows moved, 0 archives inside the window and no truncation mean no `Task` statement touched any row, so the `Task` statement count is 0 and the whole advance is non-`Task` statements. **Every window whose rows term is not 0 must be refused**: a repeat write is invisible to the rows term, a multi-row `Task` statement drives the subtraction the wrong way, and the reported non-`Task` count is an upper bound, not an estimate. (The advance-equals-rows-term case that Defect 4's fix licensed is **withdrawn** — Defect 5: the `Task` statement count is not bounded below by the rows term.)
- The bucket is **`Task`-table row writes**. Attributing those writes to the board rather than to the fleet needs an **actor dimension**, which `TaskChangeEvent` holds and no route exposes — and it must cover **archived** rows to close Defect 3's blind spot at the source. The archive's actor is already written (`kind: 'archived'`, `tasks.ts:1304-1308`).
- **What the third condition buys.** With the third condition satisfied, a `Task` statement *must* have moved a listed row, so **0 rows moved ⇒ 0 `Task` statements** — and the whole advance is non-`Task` statements. That is a derivation, not an assumption, and it is the **rows-term-0 case** — which is why both published windows survive Defect 4 unchanged, and why Defect 5 leaves them unchanged too. It still does not separate agent traffic from a board-side tag/dependency edit: both are non-`Task` statements, and only the actor dimension does that.

#### The fourth read — request parameters held fixed (2026-12-19T18:28:48Z)

§4.7's read table mixed request parameters: the first two reads used `limit=10000`, the third used `limit=400`, so the byte comparison in that table was a claim about the request as well as the payload. With the parameters fixed at `limit=400` on both sides, the comparison is clean:

| read at | status | body | rows | counter | policy hash | query hash | md5 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `2026-12-19T17:59:05Z` | 200 | 198 272 B | 384 | **1425** | `f10f9947294dd3d4` | `b3f7ffd3422d3da8` | `bc9bfc04…` |
| `2026-12-19T18:28:48Z` | 200 | 198 272 B | 384 | **1427** | `f10f9947294dd3d4` | `b3f7ffd3422d3da8` | `bc9bfc04…` |

- Both reads: **198 272 B**, 384 rows, **md5 identical**, policy hash unchanged, **query hash unchanged** (the same `limit`), and the counter advanced **1425 → 1427**.
- Over **0.49528 h**: 2 advances, **0** rows whose `updatedAt` moved → the same shape as §4.7's window: 2 non-`Task` statements, 0 `Task`-table row writes, **4.04 advances/hour**, **0.00 `Task`-row writes/hour**.
- The newest row write of any kind is still `2026-12-19T14:47:50.191Z`, now **3.68 h** before the closing read.
- This is the first window in the record in which the request parameters were held fixed **and** the payload was proven byte-identical while the counter advanced — so the separation method is demonstrated with no request confound. It does **not** close AC6: the board is idle, so 0.00/hour is a zero over an **idle** board and not a measurement of the board's monthly egress; the actor dimension is still missing; and by Defect 2 the 2 advances are statements, not writes.

#### The archival scan — the third read (2026-12-19T18:57Z)

The scan that closes Defect 3's blind spot for the two published windows. It is **not** a fifth measurement read and is **not** byte-comparable with the read table above: `includeArchived=true` changes the query hash, so its ETag and body bytes are not comparable with the `limit=400` reads. It is a separate, labelled scan.

| read | params | rows | archived rows | newest archive |
| --- | --- | --- | --- | --- |
| `2026-12-19T18:57Z` | `limit=400` | 384 | — (excluded by default) | — |
| `2026-12-19T18:57Z` | `limit=1000&includeArchived=true` | 603 | **219** | `2026-12-15T01:12:58.603Z` |

- The default list returns **384** rows and the archived-inclusive list returns **603** = 384 non-archived + 219 archived, so **384 is the complete non-archived set** — with `limit=400` the list was **not truncated**, and the "beyond the `limit`" half of the blind spot did not fire.
- **No archive falls inside either published window**: window 1 (`16:35:25Z → 17:28:59Z`) has **0** archived rows with an `archivedAt` inside it, and window 2 (`17:59:05Z → 18:28:48Z`) has **0**. The newest archive of any kind is `2026-12-15T01:12:58.603Z` — **4.68 d** before window 1's closing read and **4.72 d** before window 2's.
- **So the third condition holds for both windows**: no `Task` statement inside either window touched a row the list does not return. With it, and with 0 listed rows moved, **0 `Task` statements occurred in either window**, and the whole advance — **7** in window 1, **2** in window 2 — was non-`Task` statements.
- **What that does not settle.** "Non-`Task` statements" is still not "agent traffic": a board-side tag or dependency edit is also a non-`Task` statement. §4.7's own caveat stands, and the actor dimension is still the only thing that separates the two.

**Reproduce (the scan).**

```bash
BASE=https://tasks-api.sindustries.co.nz/api/v1
AUTH="Authorization: Bearer $ROWAN_TASKS_API_APPROVAL_TOKEN"

# 1. The archived set. includeArchived=true changes the query hash, so this
#    read is NOT byte-comparable with the limit=400 reads above.
curl -s -H "$AUTH" "$BASE/tasks?limit=1000&includeArchived=true" > /tmp/board-archived.json

# 2. Any archive inside the window? (archivedAt is on every row, including
#    the ones the default list hides.)
jq -r '.data[] | select(.archivedAt != null) | [.archivedAt, .id] | @tsv' \
  /tmp/board-archived.json | sort -r | head -5

# 3. Was the default list truncated? rows returned vs limit.
curl -s -H "$AUTH" "$BASE/tasks?limit=400" | jq '.data | length'
```

#### What this section does not do

It does not tick AC6 or AC7, does not post a verdict, does not change §4.5's or §4.6's arithmetic or any byte or rate figure already published, and does not change §4.7's measured numbers. It corrects §4.7's method, records the fourth read and the archival scan, adds Defect 4's guardrail correction and Defect 5's withdrawal of its second case (which narrows the split to the rows-term-0 case and leaves both published windows' derivation intact), and leaves the open item open — with the open item now stated correctly: AC6's egress half needs a window whose `Task`-table row writes are attributable to **human board use**, and that attribution needs the actor dimension no route exposes.

## 5. Task `feb028e2` AC7 — the compact projection's production 24-hour A/B

**This section is task `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c`'s AC7 record.** AC7 asks for "a closed 24-hour UTC window read from the same Neon route/metric/length, per-bucket series retained, compared against the baseline band (−25.6 % / +29.5 %) and against the 10 GB/month ceiling, with the method recorded". The **method** is §3's; the **window** is this task's own, for two reasons that are facts rather than choices:

- §3's ruled window **A** (`2026-12-10T08:00:00Z → 2026-12-11T08:00:00Z`) stopped being re-readable at **`2026-12-17T08:00:00Z`** — §3.0's rolling 7-day bound (`now − 7 d`) has since passed A's start, so A's per-bucket series can no longer be read or re-derived.
- §3.3's record belongs to the earlier task `f597a4a3`'s AC1, whose window was **superseded by §4**'s board-only ruling (2026-12-14).

**Nothing in §3 or §3.3 is changed by this section.** The rows, the ruled-window blocks and the series blocks above stay exactly as they are.

### 5.1 The before-window is ruled here, before the number is known

The choice is made in this commit — the commit that carries these words, which **precedes** the commit that carries the read — so the window cannot be revisited after the number is visible. §3.0's rule ("the baseline is never whichever number looks better") is upheld by the ordering, not by a promise.

<!-- ruled-window: feb028e2-before -->

```json
{
  "task": "feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c",
  "ruled": {"from": "2026-12-17T06:00:00Z", "to": "2026-12-18T06:00:00Z"},
  "buckets": 24,
  "ruled_at": "2026-12-18T06:33:00Z",
  "why": "the latest closed 24-hour UTC window, read at the earliest instant the history permits; every bucket is wholly pre-change, because the client migration that produces the compact read is not merged (origin/main carries no _comment_facts — measured 2026-12-18T06:28Z)",
  "fallbacks": [],
  "reanchor": null
}
```

<!-- ruled-window: feb028e2-after -->

```json
{
  "task": "feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c",
  "ruled": {"from": "2026-12-20T19:00:00Z", "to": "2026-12-21T19:00:00Z"},
  "buckets": 24,
  "ruled_at": "2026-12-21T10:06:12Z",
  "why": "the +48 h window, armed before its read and declared in advance: it is the window the crons read at 2026-12-21T19:00:01Z, its number did not exist when this block was committed, and no rule was relaxed to admit it (Quinn's ruling 2026-12-21T08:21:42Z, mechanism amended 2026-12-21T09:0xZ)",
  "fallbacks": [
    {"window": {"from": "2026-12-21T19:00:00Z", "to": "2026-12-22T19:00:00Z"}, "delay_hours": 24},
    {"window": {"from": "2026-12-22T19:00:00Z", "to": "2026-12-23T19:00:00Z"}, "delay_hours": 48}
  ],
  "reanchor": null,
  "deploy_instant_recorded": "2026-12-18T19:08:12Z",
  "note": "the window is RULED here, not derived. deploy_instant_recorded is the change's LAST production deploy (deployment 8670880503, sha 1b7b737d, success 2026-12-18T19:08:12Z) and is kept as provenance, but it no longer selects this window - the key is named so the read tool cannot derive from it. The window is the one the crons are armed for: +48 h after the sanctioned window [2026-12-19T19:00:00Z -> 2026-12-20T19:00:00Z], whose hours 2026-12-19T22:00Z and 2026-12-20T04:00Z carry unmatched projection starts and are refused by the admissibility checker"
}
```

**The deploy instant is recorded: `2026-12-18T19:08:12Z`.** It comes from the deploy's own record, never from the read. It is now kept as **provenance**: the block carries it under the key `deploy_instant_recorded`, not `deploy_instant`, so the read tool cannot derive a window from it — the deploy branch is taken only when the key `deploy_instant` is present. The instant is no longer what selects this window (§5.1's window is RULED in the block below); it is recorded so the block says which deploy the change was, and when.

| Deployment | sha | created | status chain | carries |
| --- | --- | --- | --- | --- |
| `8663581099` | `74867519` | `2026-12-18T13:03:19Z` | → `success` `13:09:16Z` | the compact-reader migration (`03dfd1ff` **is** an ancestor of `74867519`; `merge-base --is-ancestor` exit 0) but **not** the trim (`1b7b737d` is **not** an ancestor of `74867519`) |
| `8670880503` | `1b7b737d` | `2026-12-18T18:07:22Z` | `waiting` `18:07:23Z` → `queued` `19:04:24Z` → `in_progress` `19:04:27Z` → **`success` `19:08:12Z`** | the change's **final** form (the trim) |

Those two are the **only** production deployments since `2026-12-18T00:00:00Z` (`GET /repos/Stoffer-Industries/sindustries/deployments?environment=production`), and the live API agrees with the second: `GET https://tasks-api.sindustries.co.nz/health` answers `version 1b7b737d77369451ef1c85b6cd7da53cca206182`.

**The recorded instant is the change's LAST live traffic, not its first, and that is the reason it is this one.** A window anchored on the earlier deploy (`13:09:16Z`) would open at `2026-12-19T13:00:00Z` and carry **6 h 08 m 12 s of pre-trim traffic** in its first buckets, so it would not be *wholly post-change* — the property this derivation exists to guarantee, and the one §3.3's `11:00Z`-close precedent rests on (the API is the last surface to change, and the API is the surface this measurement is about). Anchored on the last deploy, **every bucket of the derived window is wholly post-change in the change's final form**. **What the instant still decides:** it identifies the deploy the change was, and it is the instant §5.2's deploy-gap cell is measured against. **What it no longer decides:** the window. The window is RULED in the block below, in advance, and the instant is carried beside it under a key the tools do not read.

**The window is therefore RULED, not derived: `[2026-12-20T19:00:00Z → 2026-12-21T19:00:00Z]`.** It is the +48 h window the two crons are already armed for, and it was declared **in advance** — in the commit that carries this block, which precedes the commit that carries the read — so the choice of *this* window was made before *its* number existed and no rule was relaxed to admit it (Quinn's ruling of `2026-12-21T08:21:42Z`, its mechanism amended at `08:52:18Z` and corrected at `09:53:25Z`). The derivation it replaces was `[2026-12-19T19:00:00Z → 2026-12-20T19:00:00Z]`, and that window's hours `2026-12-19T22:00Z` and `2026-12-20T04:00Z` carry unmatched projection starts, so it is refused by the admissibility checker; the ruled window is the next one. It closes at **`2026-12-21T19:00:00Z`**, and `scripts/read-neon-egress-window.mjs` refuses it before then (`the window ends at … which is in the future`), so the read cannot be taken early. The window is still **never chosen at read time**: it comes from this block, and this block is fixed **before** the read is taken.

**What is enforced for this block, and what is not.** The *ordering* is enforced: the derivation is written down before any number exists, and this block is the authority the window is taken from.

**The window is now mechanically enforced on the read side** (amended `2026-12-20T13:30:11Z`, branch `feb028e2-ac7-window-enforce`): `scripts/read-neon-egress-window.mjs` takes `--doc <record.md> --ruled-window <name>`, reads the block named in that form, and takes the window from it. The read side has **two** branches and takes them in this order: the **deploy** branch, when the block carries a `deploy_instant` key — it floors the recorded deploy instant to the hour, then adds the block's own `start_offset_hours` and `length_hours`, exactly as `scripts/fill_record.py`'s `derived_window` does, and it enforces the derivation's **constants** (`start_offset_hours` must be `24`, `length_hours` must be `24`, `align` must be `hour`) — the same fixed constants the fill refuses any other derivation against, so the block is **not** a place to re-choose the window on the read side either, and a window the fill would refuse can never be read; and the **ruled** branch, when the block carries no `deploy_instant` key and states its own `ruled` window, which the read takes verbatim. **This block now takes the ruled branch**, because its deploy instant is carried under the key `deploy_instant_recorded`: the deploy branch is taken only when the key `deploy_instant` is present, and the rename is what makes it absent. For this block the ruled window is `[2026-12-20T19:00:00Z → 2026-12-21T19:00:00Z]` — the window this section already names — and the tool refuses the read while that window has not closed. A `--from`/`--to` that disagrees with the window the block governs is **refused**, and the read's own JSON now carries the window it came from.

**What is deliberately NOT enforced on the read side, and why.** The fill also bounds the recorded deploy instant against the **before row's close** and refuses a derived window that starts at or before it (`scripts/fill_record.py:724-783`, `derived_window`). That bound is **the fill's job and is deliberately not duplicated on the read side**, for a stated reason: it is a comparison against the **before row's own authority** — the before window's close (`2026-12-18T06:00:00Z`) — which the read does not read and cannot obtain from the after block alone, so enforcing it on the read side would either duplicate that authority (a second source of truth for the before close) or bind the read to a before block it does not read. The read's own guarantee is deliberately narrower and says exactly what it is: a read covers **exactly** the window the block governs, and for a ruled block that window is **stated in the block** rather than derived from the recorded deploy instant; the read does **not** claim the deploy instant is itself bounded. The fill side **is** wired to this task's `feb028e2-*` anchors — its anchor lookup accepts any name, not only `before`/`after` — so the fill takes **this** block's own ruled window through the named branch (`fill_record.py`'s `main`, the `window_name != args.row` branch), and it is the fill, not the read, that compares the window against the before row's own authority in this section **— on the DERIVED path**. **On the RULED path this record takes, that comparison is not made at all**: the before-close bound lives inside `derived_window` (`scripts/fill_record.py:724-783`), which the ruled branch of the fill skips, and the ruled window is taken verbatim from the block by `effective_window` (`scripts/fill_record.py:507-522`). The bound therefore **holds here by fact, not by enforcement** — this record's ruled window starts `2026-12-20T19:00:00Z`, 61 h after the before-window's close (`2026-12-18T06:00:00Z`) — and **nothing in the tool checks it on this path**. Closing that gap is a tool change and is to be ruled separately; it is not settled here. **A fill has since run against this record** (§5.2's after row; the read `2026-12-21T19:00:00Z`, the count `19:34:09Z`); it ran on the ruled path, so it did not close that gap.

**The fill side is wired to this block.** `scripts/fill_record.py`'s anchor lookup accepts **any** ruled-window name — `RULED_ANCHOR_RE` matches `[a-z0-9-]+`, not only `before`/`after` — and this task's blocks are named `feb028e2-before` / `feb028e2-after`, so `--ruled-window feb028e2-after` resolves **this** block and binds it to **this** section, and §3.3's block is not reachable from it. Because this block now states its own `ruled` window, the fill takes it through the **named** branch and the after window it compares against is the one this block rules, not one derived from a deploy instant. What was still true is the last clause of the sentence this paragraph replaces: §5.2's row cells are written from the read's own output rather than by the fill, because no fill had run against this record yet. **The fill has since run against this record**, and what it wrote is in §5.2's after row and its blocks — the read's own output, refused by a tool rather than typed by the operator. **Quinn's ruling on the after row's window has been made** (`2026-12-21T08:21:42Z`, mechanism amended `08:52:18Z`, corrected `09:53:25Z`), so the ground for "no fill may run against this record until it is made" is gone; the ground that replaces it is the window's own close: **no fill may run against this record before `2026-12-21T19:00:00Z`**, because a window that has not closed cannot have a read. What the read-side change bought is unchanged: the number in §5.2's row is a number read from **exactly** this window, refused by a tool rather than by the operator's memory, and the window is carried in the read's own output next to the series.

**The deploy gap is a measured cell, not an assumption.** The distance from this before-window's close (`2026-12-18T06:00:00Z`) to the recorded deploy instant (`2026-12-18T19:08:12Z`) is **13 h 08 m 12 s** exactly, and **13 h** on the floored instant (`2026-12-18T19:00:00Z`). The gap is still measured, because the instant is still recorded — it is the recorded deploy's provenance, and the cell is a measurement of the record's own facts. **What the gap no longer does is select the window**: the window is RULED in the block above and its relation to the gap is a consequence of the ruling, not the reason for it. The `feb028e2-before` block's window is `[2026-12-17T06:00:00Z → 2026-12-18T06:00:00Z]` and the after block's is `[2026-12-20T19:00:00Z → 2026-12-21T19:00:00Z]`; the fill writes the gap cell from the recorded instant, so the two windows and the gap are three facts of the record, not one fact in two clothes.

### 5.2 Record

The read is taken by the sanctioned tool, with the assertions §3.1 names (exactly 24 buckets, first `timeframe_start` = the window start, last `timeframe_end` = the window end, contiguous buckets, series sum = the reported total) and with the series emitted in the tool's own `series` field, so the retained witness and the number come from **one** response by construction:

```bash
NEON_API_KEY=… node scripts/read-neon-egress-window.mjs \
  --from 2026-12-17T06:00:00Z --to 2026-12-18T06:00:00Z --expect-buckets 24 --counter --json
```

<!-- series-block: feb028e2-before-window-series -->

```json
[
  {"timeframe_start": "2026-12-17T06:00:00Z", "timeframe_end": "2026-12-17T07:00:00Z", "public_network_transfer_bytes": 40054644, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T07:00:00Z", "timeframe_end": "2026-12-17T08:00:00Z", "public_network_transfer_bytes": 73447782, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T08:00:00Z", "timeframe_end": "2026-12-17T09:00:00Z", "public_network_transfer_bytes": 25383677, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T09:00:00Z", "timeframe_end": "2026-12-17T10:00:00Z", "public_network_transfer_bytes": 63930395, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T10:00:00Z", "timeframe_end": "2026-12-17T11:00:00Z", "public_network_transfer_bytes": 38009353, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T11:00:00Z", "timeframe_end": "2026-12-17T12:00:00Z", "public_network_transfer_bytes": 1272083, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T12:00:00Z", "timeframe_end": "2026-12-17T13:00:00Z", "public_network_transfer_bytes": 1320187, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T13:00:00Z", "timeframe_end": "2026-12-17T14:00:00Z", "public_network_transfer_bytes": 1297518, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T14:00:00Z", "timeframe_end": "2026-12-17T15:00:00Z", "public_network_transfer_bytes": 1275699, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T15:00:00Z", "timeframe_end": "2026-12-17T16:00:00Z", "public_network_transfer_bytes": 37266280, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T16:00:00Z", "timeframe_end": "2026-12-17T17:00:00Z", "public_network_transfer_bytes": 47949008, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T17:00:00Z", "timeframe_end": "2026-12-17T18:00:00Z", "public_network_transfer_bytes": 100986304, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T18:00:00Z", "timeframe_end": "2026-12-17T19:00:00Z", "public_network_transfer_bytes": 21488708, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T19:00:00Z", "timeframe_end": "2026-12-17T20:00:00Z", "public_network_transfer_bytes": 1311851, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T20:00:00Z", "timeframe_end": "2026-12-17T21:00:00Z", "public_network_transfer_bytes": 28600931, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T21:00:00Z", "timeframe_end": "2026-12-17T22:00:00Z", "public_network_transfer_bytes": 43435290, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T22:00:00Z", "timeframe_end": "2026-12-17T23:00:00Z", "public_network_transfer_bytes": 51567374, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T23:00:00Z", "timeframe_end": "2026-12-18T00:00:00Z", "public_network_transfer_bytes": 41814913, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T00:00:00Z", "timeframe_end": "2026-12-18T01:00:00Z", "public_network_transfer_bytes": 29555148, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T01:00:00Z", "timeframe_end": "2026-12-18T02:00:00Z", "public_network_transfer_bytes": 81435076, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T02:00:00Z", "timeframe_end": "2026-12-18T03:00:00Z", "public_network_transfer_bytes": 67590463, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T03:00:00Z", "timeframe_end": "2026-12-18T04:00:00Z", "public_network_transfer_bytes": 60217808, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T04:00:00Z", "timeframe_end": "2026-12-18T05:00:00Z", "public_network_transfer_bytes": 34967656, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T05:00:00Z", "timeframe_end": "2026-12-18T06:00:00Z", "public_network_transfer_bytes": 49094517, "private_network_transfer_bytes": 0}
]
```

| Window | UTC boundaries | `data_transfer_bytes` | Observed hours | Task writes | Projected monthly bytes |
| --- | --- | --- | --- | --- | --- |
| Before (production, pre-change) | 2026-12-17T06:00:00Z → 2026-12-18T06:00:00Z | **943 272 665 B** | 24 | **6 tasks touched (lower bound)** — distinct task rows whose last write fell in the window; rows written in the window and written again after it closed are omitted (as-of 2026-12-18T06:34:09Z, +0 h 34 m 9 s after close; 601 rows listed, `includeArchived=true`); measured by `scripts/count_task_writes.py`, whose count file carries the instant and the lag | **28 298 179 950 B** (28.298 GB/month; 39 303 028 B/h) |
| After (production, post-change) | 2026-12-20T19:00:00Z → 2026-12-21T19:00:00Z | 1 913 775 456 B | 24 | 13 tasks touched (lower bound) — distinct task rows whose last write fell in the window; rows written in the window and written again after it closed are omitted — as-of 2026-12-21T19:34:09Z, +0 h 34 m 9 s after close | 57 413 263 680 B |

**§5.2's numbers are written by the tool, and the tool needs three shapes from this section that prose cannot give it.** A window's identity is the NAME of its `ruled-window` block (`feb028e2-before`, `feb028e2-after`), and the level-2 section that block lives in is the window's SCOPE: every row, series block and admissibility artefact bound to that window lives here, so the `feb028e2-*` pair's numbers are written into this section and into no other — never into §3.3's table, and never into §3.3's blocks. The three shapes are the before row's lag marker in the tool's own form (so the after row's write-mix snapshot can be compared like-for-like against it), one series row per window with each row naming its own block, and the window's own queue-instrument evidence. All of them were placeholders until the fill wrote them; **the numbers the fill wrote into this section come from the read's own output, refused by a tool rather than typed by the operator**.

| Cell | What it records | Value |
| --- | --- | --- |
| Deploy gap | the wall-clock distance from the before-window's close (`2026-12-18T06:00:00Z` — the close this section's own before-window authority records) to the change's last live traffic (the recorded deploy instant `2026-12-18T19:08:12Z`, floored to the hour) | +13 h 0 m — from the before-window's close (2026-12-18T06:00:00Z) to the recorded deploy instant, floored to the hour (2026-12-18T19:00:00Z); the recorded instant itself is 2026-12-18T19:08:12Z, +13 h 8 m 12 s from the close — the floor understates the exact distance by 0 h 8 m 12 s |
| Before→after separation | the distance between the two windows' midpoints — the before window is the one ruled in the `ruled-window: feb028e2-before` block in §5.1 and the after window is the one ruled in the `ruled-window: feb028e2-after` block in §5.1 (a +48 h shift from the sanctioned window the deploy gap would have derived) | +85 h 0 m — the distance between the two ruled windows' midpoints (the before window 2026-12-17T06:00:00Z → 2026-12-18T06:00:00Z, the after window 2026-12-20T19:00:00Z → 2026-12-21T19:00:00Z); on the RULED path this is NOT `deploy gap + 48 h` (+61 h 0 m), which is the DERIVED window's separation |

| Series (the retained witness) | UTC boundaries | Buckets | Contents |
| --- | --- | --- | --- |
| Before-window per-bucket series — route (a), the `series` field of the `2026-12-18T06:33:30Z` read's JSON output | 2026-12-17T06:00:00Z → 2026-12-18T06:00:00Z | 24 | the fenced JSON block **`feb028e2-before-window-series`** above this table — filled by that read |
| After-window per-bucket series — route (a), the `series` field of the after-window read's JSON output | 2026-12-20T19:00:00Z → 2026-12-21T19:00:00Z | 24 | the fenced JSON block **`feb028e2-after-window-series`** below this table — _pending: the after read's `series` field, pasted verbatim at the after read_ |

<!-- series-block: feb028e2-after-window-series -->

```json
[
  {
    "timeframe_start": "2026-12-20T19:00:00Z",
    "timeframe_end": "2026-12-20T20:00:00Z",
    "public_network_transfer_bytes": 100545339,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-20T20:00:00Z",
    "timeframe_end": "2026-12-20T21:00:00Z",
    "public_network_transfer_bytes": 91569494,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-20T21:00:00Z",
    "timeframe_end": "2026-12-20T22:00:00Z",
    "public_network_transfer_bytes": 91159758,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-20T22:00:00Z",
    "timeframe_end": "2026-12-20T23:00:00Z",
    "public_network_transfer_bytes": 28317904,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-20T23:00:00Z",
    "timeframe_end": "2026-12-21T00:00:00Z",
    "public_network_transfer_bytes": 72780255,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T00:00:00Z",
    "timeframe_end": "2026-12-21T01:00:00Z",
    "public_network_transfer_bytes": 65303951,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T01:00:00Z",
    "timeframe_end": "2026-12-21T02:00:00Z",
    "public_network_transfer_bytes": 100000070,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T02:00:00Z",
    "timeframe_end": "2026-12-21T03:00:00Z",
    "public_network_transfer_bytes": 131225656,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T03:00:00Z",
    "timeframe_end": "2026-12-21T04:00:00Z",
    "public_network_transfer_bytes": 64259992,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T04:00:00Z",
    "timeframe_end": "2026-12-21T05:00:00Z",
    "public_network_transfer_bytes": 31153740,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T05:00:00Z",
    "timeframe_end": "2026-12-21T06:00:00Z",
    "public_network_transfer_bytes": 69317167,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T06:00:00Z",
    "timeframe_end": "2026-12-21T07:00:00Z",
    "public_network_transfer_bytes": 40299118,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T07:00:00Z",
    "timeframe_end": "2026-12-21T08:00:00Z",
    "public_network_transfer_bytes": 64152693,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T08:00:00Z",
    "timeframe_end": "2026-12-21T09:00:00Z",
    "public_network_transfer_bytes": 60051747,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T09:00:00Z",
    "timeframe_end": "2026-12-21T10:00:00Z",
    "public_network_transfer_bytes": 81209700,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T10:00:00Z",
    "timeframe_end": "2026-12-21T11:00:00Z",
    "public_network_transfer_bytes": 45170974,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T11:00:00Z",
    "timeframe_end": "2026-12-21T12:00:00Z",
    "public_network_transfer_bytes": 76104336,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T12:00:00Z",
    "timeframe_end": "2026-12-21T13:00:00Z",
    "public_network_transfer_bytes": 51013458,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T13:00:00Z",
    "timeframe_end": "2026-12-21T14:00:00Z",
    "public_network_transfer_bytes": 51297433,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T14:00:00Z",
    "timeframe_end": "2026-12-21T15:00:00Z",
    "public_network_transfer_bytes": 84023644,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T15:00:00Z",
    "timeframe_end": "2026-12-21T16:00:00Z",
    "public_network_transfer_bytes": 51407430,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T16:00:00Z",
    "timeframe_end": "2026-12-21T17:00:00Z",
    "public_network_transfer_bytes": 47333604,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T17:00:00Z",
    "timeframe_end": "2026-12-21T18:00:00Z",
    "public_network_transfer_bytes": 170566984,
    "private_network_transfer_bytes": 0
  },
  {
    "timeframe_start": "2026-12-21T18:00:00Z",
    "timeframe_end": "2026-12-21T19:00:00Z",
    "public_network_transfer_bytes": 245511009,
    "private_network_transfer_bytes": 0
  }
]
```

<!-- projection-admissibility: feb028e2-after -->

```json
{
  "schemaVersion": 2,
  "window": {
    "from": "2026-12-20T19:00:00Z",
    "to": "2026-12-21T19:00:00Z"
  },
  "ledger": "/Users/quinnstoffer/.openclaw/state/task-projection-runs.jsonl",
  "admissible": true,
  "reasons": [],
  "hours": [
    {
      "from": "2026-12-20T19:00:00Z",
      "to": "2026-12-20T20:00:00Z",
      "admissible": true,
      "completedRuns": 9,
      "nonVacuousRuns": 9,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 73,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-20T20:00:00Z",
      "to": "2026-12-20T21:00:00Z",
      "admissible": true,
      "completedRuns": 10,
      "nonVacuousRuns": 10,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 76,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-20T21:00:00Z",
      "to": "2026-12-20T22:00:00Z",
      "admissible": true,
      "completedRuns": 9,
      "nonVacuousRuns": 8,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 78,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-20T22:00:00Z",
      "to": "2026-12-20T23:00:00Z",
      "admissible": true,
      "completedRuns": 8,
      "nonVacuousRuns": 8,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 78,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-20T23:00:00Z",
      "to": "2026-12-21T00:00:00Z",
      "admissible": true,
      "completedRuns": 7,
      "nonVacuousRuns": 6,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 78,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T00:00:00Z",
      "to": "2026-12-21T01:00:00Z",
      "admissible": true,
      "completedRuns": 7,
      "nonVacuousRuns": 7,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 78,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T01:00:00Z",
      "to": "2026-12-21T02:00:00Z",
      "admissible": true,
      "completedRuns": 8,
      "nonVacuousRuns": 7,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 78,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T02:00:00Z",
      "to": "2026-12-21T03:00:00Z",
      "admissible": true,
      "completedRuns": 7,
      "nonVacuousRuns": 7,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 78,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T03:00:00Z",
      "to": "2026-12-21T04:00:00Z",
      "admissible": true,
      "completedRuns": 4,
      "nonVacuousRuns": 4,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 59,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T04:00:00Z",
      "to": "2026-12-21T05:00:00Z",
      "admissible": true,
      "completedRuns": 4,
      "nonVacuousRuns": 2,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T05:00:00Z",
      "to": "2026-12-21T06:00:00Z",
      "admissible": true,
      "completedRuns": 5,
      "nonVacuousRuns": 4,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T06:00:00Z",
      "to": "2026-12-21T07:00:00Z",
      "admissible": true,
      "completedRuns": 6,
      "nonVacuousRuns": 6,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T07:00:00Z",
      "to": "2026-12-21T08:00:00Z",
      "admissible": true,
      "completedRuns": 7,
      "nonVacuousRuns": 6,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Ivy",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T08:00:00Z",
      "to": "2026-12-21T09:00:00Z",
      "admissible": true,
      "completedRuns": 7,
      "nonVacuousRuns": 6,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T09:00:00Z",
      "to": "2026-12-21T10:00:00Z",
      "admissible": true,
      "completedRuns": 6,
      "nonVacuousRuns": 5,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T10:00:00Z",
      "to": "2026-12-21T11:00:00Z",
      "admissible": true,
      "completedRuns": 7,
      "nonVacuousRuns": 6,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T11:00:00Z",
      "to": "2026-12-21T12:00:00Z",
      "admissible": true,
      "completedRuns": 6,
      "nonVacuousRuns": 5,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T12:00:00Z",
      "to": "2026-12-21T13:00:00Z",
      "admissible": true,
      "completedRuns": 8,
      "nonVacuousRuns": 7,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T13:00:00Z",
      "to": "2026-12-21T14:00:00Z",
      "admissible": true,
      "completedRuns": 6,
      "nonVacuousRuns": 5,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T14:00:00Z",
      "to": "2026-12-21T15:00:00Z",
      "admissible": true,
      "completedRuns": 8,
      "nonVacuousRuns": 7,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T15:00:00Z",
      "to": "2026-12-21T16:00:00Z",
      "admissible": true,
      "completedRuns": 6,
      "nonVacuousRuns": 5,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 58,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T16:00:00Z",
      "to": "2026-12-21T17:00:00Z",
      "admissible": true,
      "completedRuns": 6,
      "nonVacuousRuns": 6,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 60,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Lox",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T17:00:00Z",
      "to": "2026-12-21T18:00:00Z",
      "admissible": true,
      "completedRuns": 7,
      "nonVacuousRuns": 5,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 62,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Quinn",
        "Rowan"
      ]
    },
    {
      "from": "2026-12-21T18:00:00Z",
      "to": "2026-12-21T19:00:00Z",
      "admissible": true,
      "completedRuns": 15,
      "nonVacuousRuns": 6,
      "incompleteRuns": [],
      "maxHydratedTaskCount": 64,
      "maxOmissionCount": 0,
      "omittedTaskIds": [],
      "agents": [
        "Ash",
        "Lox",
        "Quinn",
        "Rowan"
      ]
    }
  ],
  "completedRunCount": 173,
  "omissionCountTotal": 0
}
```

**The window's queue-instrument evidence is per window, and it is here because the window is.** The compact-projection ledger is append-only and every pass writes a start/completion pair into it; the artefact built from that ledger for one window says whether that window's hours are covered, so it is evidence for one window and for no other. The anchor is therefore named (`projection-admissibility: feb028e2-after`) and the block lives in this section, beside the window it speaks for; §3.3's own anchor and block (§3.3, for the earlier task's window) are a different window's evidence and stay where they are. The fill refuses the after row unless the artefact for **this** window's exact 24 hours is admissible, and writes the artefact into this block when it does. The block carries the artefact for this window's exact 24 hours: `admissible true`, `reasons []`, all 24 hours admissible, no incomplete run, no omission, 173 completed runs in all. (The earlier +24 h window the deploy gap would have derived was **not** admissible — two of its hours carry an unmatched projection start — and it is the RULED window that the fill wrote.)

**The read's own provenance.** `read_at` **`2026-12-18T06:33:30Z`**; 24 buckets; `dropped_partial_tail` **0**; first bucket `timeframe_start` = the window start (`2026-12-17T06:00:00Z`); last bucket `timeframe_end` = the window end (`2026-12-18T06:00:00Z`); `private_network_transfer_bytes` **0** in every bucket; the series sum equals the reported total (`943 272 665 B`) — the number and the witness come from one response by construction. The named sanity band, the cumulative counter, is **`UNAVAILABLE`**: the counter route answered **HTTP 429** ("rate limit is exceeded") at the read. A 429 on the band never touches the window number (§3.1), so the window stands and the band cell keeps its evidence.

### 5.3 Two facts this read settles, both of which must be settled BEFORE the after-window

**1. The project-wide window is 2.83× AC7's 10 GB/month ceiling — before any change lands.** The measured window projects to **28.298 GB/month** against a ceiling of **10 GB/month**. So AC7's ceiling cannot be a claim about the project's whole transfer: the visible board's list traffic dominates the counters (§1), and the compact projection only shrinks the **automation clients'** reads — it does not touch the board's read at all (AC6 requires the board's route to be byte-for-byte unchanged). The project-wide window therefore cannot measure the agent-driven subset on its own. **AC7's scope needs a ruling before the after-window is read**, exactly as §3.0 requires the window to be ruled before the number is known: a scope settled after the after-window's number is visible is a scope chosen to fit the number. This is the same shape as the earlier task's AC1, which was re-scoped to a board-only measurement on 2026-12-14 (`f597a4a3`, ruling `b3807791`).

**2. The −25.6 % / +29.5 % band was measured in a traffic regime that no longer exists.** The band was computed across 24-hour totals of **1 724 440 000 B … 2 960 322 631 B** (the `2026-12-08` → `2026-12-10` series). This window is **943 272 665 B** — **54.7 %** of the lowest of them, and **34.1 %** of §1's 2.766 GB/day baseline run rate. The traffic fell because the conditional-read work reached production on `2026-12-11` (`27b6fe83`, release `v47`) and `2026-12-14` (`18e363c6`, the card-projection triggers): the board's list poll answers `304` instead of resending ~192 KB. Read against the old band, the after-window would show a **step change in the traffic mix** and could be scored as a reduction that the compact projection did not cause. **The band must be re-anchored against comparable post-conditional-read windows** — measured before the change, from the same route, in the same way.

**What this read does not do.** It does not measure the agent-driven subset (it measures the whole project — see 1). It does not fill the `Task writes` cell, which is `scripts/count_task_writes.py`'s and is filled from the count file, never by hand. And it claims no AC: AC7's own checkbox is Tom's and QA's gate.


### 5.4 The band is re-anchored — the rule, fixed before the band is computed

§5.3's fact 2 requires the band to be re-anchored "against comparable post-conditional-read windows — measured before the change, from the same route, in the same way". This section fixes **how** that re-anchoring is done, before any band statistic is computed from it. Nothing in §3, §3.3 or §5.1–§5.3 changes, and nothing here reads the after-window.

**Why this was time-critical, and not optional.** The history's lower bound rolls at `now − 7 d` (§3.0). The series read below begins at `2026-12-11T12:00:00Z`, so those buckets stop being re-readable at **`2026-12-18T12:00:00Z`** — hours after the read. A band re-anchored *after* the merge would have to be re-anchored against a regime that already contains the change it is measuring against, and the pre-change half of the series would be gone. This is the §3.0 lesson ("a 7-day bound turns a measurement into a deadline") applied to the band rather than to the window: the band's own evidence had an expiry, and it was hours from expiry.

**The read** — the same tool, the same route, the same metric, the same granularity and the same assertions as §5.2, in two contiguous chunks because the route's `limit` is 100 buckets and the span is longer:

```bash
NEON_API_KEY=… node scripts/read-neon-egress-window.mjs \
  --from 2026-12-11T12:00:00Z --to 2026-12-15T12:00:00Z --expect-buckets 96 --json
NEON_API_KEY=… node scripts/read-neon-egress-window.mjs \
  --from 2026-12-15T12:00:00Z --to 2026-12-18T06:00:00Z --expect-buckets 66 --json
```

| Chunk | Window | Buckets | `read_at` | `dropped_partial_tail` | Public bytes | Private bytes |
| --- | --- | --- | --- | --- | --- | --- |
| A | 2026-12-11T12:00:00Z → 2026-12-15T12:00:00Z | 96 | 2026-12-18T07:02:57Z | 0 | 4 867 814 931 B | 0 (every bucket) |
| B | 2026-12-15T12:00:00Z → 2026-12-18T06:00:00Z | 66 | 2026-12-18T07:02:58Z | 0 | 2 590 533 982 B | 0 (every bucket) |

The two chunks share one boundary (chunk A's last bucket ends exactly where chunk B's first begins), the combined series is **162 contiguous hourly buckets** covering `2026-12-11T12:00:00Z → 2026-12-18T06:00:00Z`, and its sum equals the two chunks' totals. The series **reproduces §5.2's before-window exactly** (943 272 665 B over `2026-12-17T06:00:00Z → 2026-12-18T06:00:00Z`), which is the cross-check that the two reads and the earlier read came off the same series.

**The rule.**

1. **The series** is every readable hourly bucket from the first wholly-post-`v47` hour (`2026-12-11T12:00:00Z` — the conditional-read release landed at `2026-12-11T11:12:48Z`, §3.3) to the last closed hour of §5.2's before-window (`2026-12-18T06:00:00Z`). No bucket inside that span is skipped, and no bucket outside it is read.
2. **Two sets** are enumerated from the series, both by rule and not by result. The **context set** is every adjacent 24-bucket window in the series. The **governing set** is every adjacent 24-bucket window that begins wholly after the card-projection revision triggers' production deploy (`2026-12-14T00:34:42Z`, PR #1225 / `18e363c6`, CI run `49185210955`, §4.1) — the last regime change before this read, so the traffic mix is stable only inside it. **No window is excluded from either set**, including the governing set's first window, which begins immediately after that deploy.
3. **The band** is the spread of a set's 24-hour totals around that set's **median** total, stated as `(min/median − 1, max/median − 1)`, with the set's `max/min` ratio beside it.
4. **The band that governs AC7's comparison is the governing set's**, because the after-window lies inside that regime and no window outside it is comparable to it. The context set is the outer envelope and is reported beside it, never substituted for it.
5. The non-overlapping **daily grid** (windows beginning at `06:00:00Z`, the grid of §5.2's before-window) is reported as context only; it is never the band.
6. A **pre-change trend** in the daily totals is a named confound and is reported beside the band. The comparison is **not** trend-adjusted unless a ruling says so; until then the raw comparison against the band is what is read.
7. **Fallback:** if the governing set has fewer than three windows, the context set governs, with the confound named in the same row.

**What this rule does not claim.** The series was read at `2026-12-18T07:02:57Z`, **before** this rule was committed, so this rule is *not* claimed to have preceded the data. What it does guarantee does not depend on that ordering: the series is complete (both chunks satisfy the tool's own assertions — bucket count, first bucket at the window start, last bucket ending at the window end, contiguity, series sum = total — and the two chunks share one boundary); both sets are enumerated over the **whole** series, so no window is selected, excluded, re-read or re-timed; and the governing set is fixed by the deploy record rather than by a number. What no rule can fix after the fact is the decision to read at all — and that decision was forced by the expiry, not by a number.

<!-- series-block: feb028e2-reanchor-series -->

```json
[
  {"timeframe_start": "2026-12-11T12:00:00Z", "timeframe_end": "2026-12-11T13:00:00Z", "public_network_transfer_bytes": 30691035, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T13:00:00Z", "timeframe_end": "2026-12-11T14:00:00Z", "public_network_transfer_bytes": 8810584, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T14:00:00Z", "timeframe_end": "2026-12-11T15:00:00Z", "public_network_transfer_bytes": 696782, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T15:00:00Z", "timeframe_end": "2026-12-11T16:00:00Z", "public_network_transfer_bytes": 26052647, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T16:00:00Z", "timeframe_end": "2026-12-11T17:00:00Z", "public_network_transfer_bytes": 24011830, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T17:00:00Z", "timeframe_end": "2026-12-11T18:00:00Z", "public_network_transfer_bytes": 40303931, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T18:00:00Z", "timeframe_end": "2026-12-11T19:00:00Z", "public_network_transfer_bytes": 47801875, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T19:00:00Z", "timeframe_end": "2026-12-11T20:00:00Z", "public_network_transfer_bytes": 39179709, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T20:00:00Z", "timeframe_end": "2026-12-11T21:00:00Z", "public_network_transfer_bytes": 90095276, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T21:00:00Z", "timeframe_end": "2026-12-11T22:00:00Z", "public_network_transfer_bytes": 42760419, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T22:00:00Z", "timeframe_end": "2026-12-11T23:00:00Z", "public_network_transfer_bytes": 30952520, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-11T23:00:00Z", "timeframe_end": "2026-12-12T00:00:00Z", "public_network_transfer_bytes": 32763790, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T00:00:00Z", "timeframe_end": "2026-12-12T01:00:00Z", "public_network_transfer_bytes": 45668859, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T01:00:00Z", "timeframe_end": "2026-12-12T02:00:00Z", "public_network_transfer_bytes": 39449478, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T02:00:00Z", "timeframe_end": "2026-12-12T03:00:00Z", "public_network_transfer_bytes": 18248029, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T03:00:00Z", "timeframe_end": "2026-12-12T04:00:00Z", "public_network_transfer_bytes": 43203315, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T04:00:00Z", "timeframe_end": "2026-12-12T05:00:00Z", "public_network_transfer_bytes": 38790563, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T05:00:00Z", "timeframe_end": "2026-12-12T06:00:00Z", "public_network_transfer_bytes": 41515858, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T06:00:00Z", "timeframe_end": "2026-12-12T07:00:00Z", "public_network_transfer_bytes": 27792559, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T07:00:00Z", "timeframe_end": "2026-12-12T08:00:00Z", "public_network_transfer_bytes": 31516649, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T08:00:00Z", "timeframe_end": "2026-12-12T09:00:00Z", "public_network_transfer_bytes": 24998989, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T09:00:00Z", "timeframe_end": "2026-12-12T10:00:00Z", "public_network_transfer_bytes": 44228021, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T10:00:00Z", "timeframe_end": "2026-12-12T11:00:00Z", "public_network_transfer_bytes": 16556372, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T11:00:00Z", "timeframe_end": "2026-12-12T12:00:00Z", "public_network_transfer_bytes": 24700497, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T12:00:00Z", "timeframe_end": "2026-12-12T13:00:00Z", "public_network_transfer_bytes": 23559023, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T13:00:00Z", "timeframe_end": "2026-12-12T14:00:00Z", "public_network_transfer_bytes": 6082454, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T14:00:00Z", "timeframe_end": "2026-12-12T15:00:00Z", "public_network_transfer_bytes": 855318, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T15:00:00Z", "timeframe_end": "2026-12-12T16:00:00Z", "public_network_transfer_bytes": 15354539, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T16:00:00Z", "timeframe_end": "2026-12-12T17:00:00Z", "public_network_transfer_bytes": 27332717, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T17:00:00Z", "timeframe_end": "2026-12-12T18:00:00Z", "public_network_transfer_bytes": 34166695, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T18:00:00Z", "timeframe_end": "2026-12-12T19:00:00Z", "public_network_transfer_bytes": 19178314, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T19:00:00Z", "timeframe_end": "2026-12-12T20:00:00Z", "public_network_transfer_bytes": 7422982, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T20:00:00Z", "timeframe_end": "2026-12-12T21:00:00Z", "public_network_transfer_bytes": 19328075, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T21:00:00Z", "timeframe_end": "2026-12-12T22:00:00Z", "public_network_transfer_bytes": 31397687, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T22:00:00Z", "timeframe_end": "2026-12-12T23:00:00Z", "public_network_transfer_bytes": 21949217, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-12T23:00:00Z", "timeframe_end": "2026-12-13T00:00:00Z", "public_network_transfer_bytes": 26698308, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T00:00:00Z", "timeframe_end": "2026-12-13T01:00:00Z", "public_network_transfer_bytes": 31421866, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T01:00:00Z", "timeframe_end": "2026-12-13T02:00:00Z", "public_network_transfer_bytes": 55218500, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T02:00:00Z", "timeframe_end": "2026-12-13T03:00:00Z", "public_network_transfer_bytes": 31585971, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T03:00:00Z", "timeframe_end": "2026-12-13T04:00:00Z", "public_network_transfer_bytes": 27424664, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T04:00:00Z", "timeframe_end": "2026-12-13T05:00:00Z", "public_network_transfer_bytes": 26797737, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T05:00:00Z", "timeframe_end": "2026-12-13T06:00:00Z", "public_network_transfer_bytes": 30483405, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T06:00:00Z", "timeframe_end": "2026-12-13T07:00:00Z", "public_network_transfer_bytes": 27214771, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T07:00:00Z", "timeframe_end": "2026-12-13T08:00:00Z", "public_network_transfer_bytes": 42175765, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T08:00:00Z", "timeframe_end": "2026-12-13T09:00:00Z", "public_network_transfer_bytes": 45975167, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T09:00:00Z", "timeframe_end": "2026-12-13T10:00:00Z", "public_network_transfer_bytes": 43560226, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T10:00:00Z", "timeframe_end": "2026-12-13T11:00:00Z", "public_network_transfer_bytes": 30880425, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T11:00:00Z", "timeframe_end": "2026-12-13T12:00:00Z", "public_network_transfer_bytes": 36716411, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T12:00:00Z", "timeframe_end": "2026-12-13T13:00:00Z", "public_network_transfer_bytes": 126324661, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T13:00:00Z", "timeframe_end": "2026-12-13T14:00:00Z", "public_network_transfer_bytes": 40419859, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T14:00:00Z", "timeframe_end": "2026-12-13T15:00:00Z", "public_network_transfer_bytes": 29465227, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T15:00:00Z", "timeframe_end": "2026-12-13T16:00:00Z", "public_network_transfer_bytes": 37071144, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T16:00:00Z", "timeframe_end": "2026-12-13T17:00:00Z", "public_network_transfer_bytes": 25612130, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T17:00:00Z", "timeframe_end": "2026-12-13T18:00:00Z", "public_network_transfer_bytes": 40953309, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T18:00:00Z", "timeframe_end": "2026-12-13T19:00:00Z", "public_network_transfer_bytes": 28413866, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T19:00:00Z", "timeframe_end": "2026-12-13T20:00:00Z", "public_network_transfer_bytes": 48947272, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T20:00:00Z", "timeframe_end": "2026-12-13T21:00:00Z", "public_network_transfer_bytes": 40535017, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T21:00:00Z", "timeframe_end": "2026-12-13T22:00:00Z", "public_network_transfer_bytes": 50162110, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T22:00:00Z", "timeframe_end": "2026-12-13T23:00:00Z", "public_network_transfer_bytes": 34417045, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-13T23:00:00Z", "timeframe_end": "2026-12-14T00:00:00Z", "public_network_transfer_bytes": 52873576, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T00:00:00Z", "timeframe_end": "2026-12-14T01:00:00Z", "public_network_transfer_bytes": 138927226, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T01:00:00Z", "timeframe_end": "2026-12-14T02:00:00Z", "public_network_transfer_bytes": 135974916, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T02:00:00Z", "timeframe_end": "2026-12-14T03:00:00Z", "public_network_transfer_bytes": 67819201, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T03:00:00Z", "timeframe_end": "2026-12-14T04:00:00Z", "public_network_transfer_bytes": 110242303, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T04:00:00Z", "timeframe_end": "2026-12-14T05:00:00Z", "public_network_transfer_bytes": 67879595, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T05:00:00Z", "timeframe_end": "2026-12-14T06:00:00Z", "public_network_transfer_bytes": 201935509, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T06:00:00Z", "timeframe_end": "2026-12-14T07:00:00Z", "public_network_transfer_bytes": 138552374, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T07:00:00Z", "timeframe_end": "2026-12-14T08:00:00Z", "public_network_transfer_bytes": 134404836, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T08:00:00Z", "timeframe_end": "2026-12-14T09:00:00Z", "public_network_transfer_bytes": 64377348, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T09:00:00Z", "timeframe_end": "2026-12-14T10:00:00Z", "public_network_transfer_bytes": 96715683, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T10:00:00Z", "timeframe_end": "2026-12-14T11:00:00Z", "public_network_transfer_bytes": 120894228, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T11:00:00Z", "timeframe_end": "2026-12-14T12:00:00Z", "public_network_transfer_bytes": 112715415, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T12:00:00Z", "timeframe_end": "2026-12-14T13:00:00Z", "public_network_transfer_bytes": 83048469, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T13:00:00Z", "timeframe_end": "2026-12-14T14:00:00Z", "public_network_transfer_bytes": 159398086, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T14:00:00Z", "timeframe_end": "2026-12-14T15:00:00Z", "public_network_transfer_bytes": 15445545, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T15:00:00Z", "timeframe_end": "2026-12-14T16:00:00Z", "public_network_transfer_bytes": 77005585, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T16:00:00Z", "timeframe_end": "2026-12-14T17:00:00Z", "public_network_transfer_bytes": 66813396, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T17:00:00Z", "timeframe_end": "2026-12-14T18:00:00Z", "public_network_transfer_bytes": 40925444, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T18:00:00Z", "timeframe_end": "2026-12-14T19:00:00Z", "public_network_transfer_bytes": 5326326, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T19:00:00Z", "timeframe_end": "2026-12-14T20:00:00Z", "public_network_transfer_bytes": 36294519, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T20:00:00Z", "timeframe_end": "2026-12-14T21:00:00Z", "public_network_transfer_bytes": 55562559, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T21:00:00Z", "timeframe_end": "2026-12-14T22:00:00Z", "public_network_transfer_bytes": 60984611, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T22:00:00Z", "timeframe_end": "2026-12-14T23:00:00Z", "public_network_transfer_bytes": 61044294, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-14T23:00:00Z", "timeframe_end": "2026-12-15T00:00:00Z", "public_network_transfer_bytes": 35245194, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T00:00:00Z", "timeframe_end": "2026-12-15T01:00:00Z", "public_network_transfer_bytes": 61104820, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T01:00:00Z", "timeframe_end": "2026-12-15T02:00:00Z", "public_network_transfer_bytes": 86531741, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T02:00:00Z", "timeframe_end": "2026-12-15T03:00:00Z", "public_network_transfer_bytes": 2865921, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T03:00:00Z", "timeframe_end": "2026-12-15T04:00:00Z", "public_network_transfer_bytes": 22540674, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T04:00:00Z", "timeframe_end": "2026-12-15T05:00:00Z", "public_network_transfer_bytes": 2835687, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T05:00:00Z", "timeframe_end": "2026-12-15T06:00:00Z", "public_network_transfer_bytes": 25659885, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T06:00:00Z", "timeframe_end": "2026-12-15T07:00:00Z", "public_network_transfer_bytes": 179483727, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T07:00:00Z", "timeframe_end": "2026-12-15T08:00:00Z", "public_network_transfer_bytes": 98079654, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T08:00:00Z", "timeframe_end": "2026-12-15T09:00:00Z", "public_network_transfer_bytes": 51670778, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T09:00:00Z", "timeframe_end": "2026-12-15T10:00:00Z", "public_network_transfer_bytes": 31251320, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T10:00:00Z", "timeframe_end": "2026-12-15T11:00:00Z", "public_network_transfer_bytes": 93592671, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T11:00:00Z", "timeframe_end": "2026-12-15T12:00:00Z", "public_network_transfer_bytes": 95900351, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T12:00:00Z", "timeframe_end": "2026-12-15T13:00:00Z", "public_network_transfer_bytes": 49030474, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T13:00:00Z", "timeframe_end": "2026-12-15T14:00:00Z", "public_network_transfer_bytes": 79571793, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T14:00:00Z", "timeframe_end": "2026-12-15T15:00:00Z", "public_network_transfer_bytes": 20839922, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T15:00:00Z", "timeframe_end": "2026-12-15T16:00:00Z", "public_network_transfer_bytes": 15264791, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T16:00:00Z", "timeframe_end": "2026-12-15T17:00:00Z", "public_network_transfer_bytes": 10859122, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T17:00:00Z", "timeframe_end": "2026-12-15T18:00:00Z", "public_network_transfer_bytes": 92104605, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T18:00:00Z", "timeframe_end": "2026-12-15T19:00:00Z", "public_network_transfer_bytes": 35976732, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T19:00:00Z", "timeframe_end": "2026-12-15T20:00:00Z", "public_network_transfer_bytes": 1290755, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T20:00:00Z", "timeframe_end": "2026-12-15T21:00:00Z", "public_network_transfer_bytes": 21150809, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T21:00:00Z", "timeframe_end": "2026-12-15T22:00:00Z", "public_network_transfer_bytes": 1242459, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T22:00:00Z", "timeframe_end": "2026-12-15T23:00:00Z", "public_network_transfer_bytes": 1237259, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-15T23:00:00Z", "timeframe_end": "2026-12-16T00:00:00Z", "public_network_transfer_bytes": 1236687, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T00:00:00Z", "timeframe_end": "2026-12-16T01:00:00Z", "public_network_transfer_bytes": 14969501, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T01:00:00Z", "timeframe_end": "2026-12-16T02:00:00Z", "public_network_transfer_bytes": 106686071, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T02:00:00Z", "timeframe_end": "2026-12-16T03:00:00Z", "public_network_transfer_bytes": 61711941, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T03:00:00Z", "timeframe_end": "2026-12-16T04:00:00Z", "public_network_transfer_bytes": 51338467, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T04:00:00Z", "timeframe_end": "2026-12-16T05:00:00Z", "public_network_transfer_bytes": 21751419, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T05:00:00Z", "timeframe_end": "2026-12-16T06:00:00Z", "public_network_transfer_bytes": 21612449, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T06:00:00Z", "timeframe_end": "2026-12-16T07:00:00Z", "public_network_transfer_bytes": 22756799, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T07:00:00Z", "timeframe_end": "2026-12-16T08:00:00Z", "public_network_transfer_bytes": 88250333, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T08:00:00Z", "timeframe_end": "2026-12-16T09:00:00Z", "public_network_transfer_bytes": 20593133, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T09:00:00Z", "timeframe_end": "2026-12-16T10:00:00Z", "public_network_transfer_bytes": 1170873, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T10:00:00Z", "timeframe_end": "2026-12-16T11:00:00Z", "public_network_transfer_bytes": 25506119, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T11:00:00Z", "timeframe_end": "2026-12-16T12:00:00Z", "public_network_transfer_bytes": 79056663, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T12:00:00Z", "timeframe_end": "2026-12-16T13:00:00Z", "public_network_transfer_bytes": 38377466, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T13:00:00Z", "timeframe_end": "2026-12-16T14:00:00Z", "public_network_transfer_bytes": 69274854, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T14:00:00Z", "timeframe_end": "2026-12-16T15:00:00Z", "public_network_transfer_bytes": 41771199, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T15:00:00Z", "timeframe_end": "2026-12-16T16:00:00Z", "public_network_transfer_bytes": 58137037, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T16:00:00Z", "timeframe_end": "2026-12-16T17:00:00Z", "public_network_transfer_bytes": 38054599, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T17:00:00Z", "timeframe_end": "2026-12-16T18:00:00Z", "public_network_transfer_bytes": 86536242, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T18:00:00Z", "timeframe_end": "2026-12-16T19:00:00Z", "public_network_transfer_bytes": 46106182, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T19:00:00Z", "timeframe_end": "2026-12-16T20:00:00Z", "public_network_transfer_bytes": 28020100, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T20:00:00Z", "timeframe_end": "2026-12-16T21:00:00Z", "public_network_transfer_bytes": 29038485, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T21:00:00Z", "timeframe_end": "2026-12-16T22:00:00Z", "public_network_transfer_bytes": 46801081, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T22:00:00Z", "timeframe_end": "2026-12-16T23:00:00Z", "public_network_transfer_bytes": 24727864, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-16T23:00:00Z", "timeframe_end": "2026-12-17T00:00:00Z", "public_network_transfer_bytes": 31022925, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T00:00:00Z", "timeframe_end": "2026-12-17T01:00:00Z", "public_network_transfer_bytes": 34859344, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T01:00:00Z", "timeframe_end": "2026-12-17T02:00:00Z", "public_network_transfer_bytes": 53525254, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T02:00:00Z", "timeframe_end": "2026-12-17T03:00:00Z", "public_network_transfer_bytes": 27958494, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T03:00:00Z", "timeframe_end": "2026-12-17T04:00:00Z", "public_network_transfer_bytes": 62061728, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T04:00:00Z", "timeframe_end": "2026-12-17T05:00:00Z", "public_network_transfer_bytes": 33329973, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T05:00:00Z", "timeframe_end": "2026-12-17T06:00:00Z", "public_network_transfer_bytes": 52449314, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T06:00:00Z", "timeframe_end": "2026-12-17T07:00:00Z", "public_network_transfer_bytes": 40054644, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T07:00:00Z", "timeframe_end": "2026-12-17T08:00:00Z", "public_network_transfer_bytes": 73447782, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T08:00:00Z", "timeframe_end": "2026-12-17T09:00:00Z", "public_network_transfer_bytes": 25383677, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T09:00:00Z", "timeframe_end": "2026-12-17T10:00:00Z", "public_network_transfer_bytes": 63930395, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T10:00:00Z", "timeframe_end": "2026-12-17T11:00:00Z", "public_network_transfer_bytes": 38009353, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T11:00:00Z", "timeframe_end": "2026-12-17T12:00:00Z", "public_network_transfer_bytes": 1272083, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T12:00:00Z", "timeframe_end": "2026-12-17T13:00:00Z", "public_network_transfer_bytes": 1320187, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T13:00:00Z", "timeframe_end": "2026-12-17T14:00:00Z", "public_network_transfer_bytes": 1297518, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T14:00:00Z", "timeframe_end": "2026-12-17T15:00:00Z", "public_network_transfer_bytes": 1275699, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T15:00:00Z", "timeframe_end": "2026-12-17T16:00:00Z", "public_network_transfer_bytes": 37266280, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T16:00:00Z", "timeframe_end": "2026-12-17T17:00:00Z", "public_network_transfer_bytes": 47949008, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T17:00:00Z", "timeframe_end": "2026-12-17T18:00:00Z", "public_network_transfer_bytes": 100986304, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T18:00:00Z", "timeframe_end": "2026-12-17T19:00:00Z", "public_network_transfer_bytes": 21488708, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T19:00:00Z", "timeframe_end": "2026-12-17T20:00:00Z", "public_network_transfer_bytes": 1311851, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T20:00:00Z", "timeframe_end": "2026-12-17T21:00:00Z", "public_network_transfer_bytes": 28600931, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T21:00:00Z", "timeframe_end": "2026-12-17T22:00:00Z", "public_network_transfer_bytes": 43435290, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T22:00:00Z", "timeframe_end": "2026-12-17T23:00:00Z", "public_network_transfer_bytes": 51567374, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-17T23:00:00Z", "timeframe_end": "2026-12-18T00:00:00Z", "public_network_transfer_bytes": 41814913, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T00:00:00Z", "timeframe_end": "2026-12-18T01:00:00Z", "public_network_transfer_bytes": 29555148, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T01:00:00Z", "timeframe_end": "2026-12-18T02:00:00Z", "public_network_transfer_bytes": 81435076, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T02:00:00Z", "timeframe_end": "2026-12-18T03:00:00Z", "public_network_transfer_bytes": 67590463, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T03:00:00Z", "timeframe_end": "2026-12-18T04:00:00Z", "public_network_transfer_bytes": 60217808, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T04:00:00Z", "timeframe_end": "2026-12-18T05:00:00Z", "public_network_transfer_bytes": 34967656, "private_network_transfer_bytes": 0}
  {"timeframe_start": "2026-12-18T05:00:00Z", "timeframe_end": "2026-12-18T06:00:00Z", "public_network_transfer_bytes": 49094517, "private_network_transfer_bytes": 0}
]
```

### 5.5 The band, re-anchored — the numbers, and what they do to AC7's A/B

Computed from §5.4's rule, over the series retained in §5.4's block. Every number below is a statistic of the enumerated sets; none is a window read of its own.

| Set | Windows | Median 24 h total | Min | Max | Spread around the median | `max/min` |
| --- | --- | --- | --- | --- | --- | --- |
| **Governing** (wholly after `2026-12-14T00:34:42Z`) | **78** | **1 029 336 441 B** | 824 259 229 B (`2026-12-15T14:00:00Z` → `2026-12-16T14:00:00Z`) | 2 009 710 256 B (`2026-12-14T01:00:00Z` → `2026-12-15T01:00:00Z`) | **−19.9 % / +95.2 %** | 2.4382 |
| Context (whole series) | 139 | 996 970 642 B | 605 472 771 B (`2026-12-12T07:00:00Z` → `2026-12-13T07:00:00Z`) | 2 105 161 044 B (`2026-12-13T23:00:00Z` → `2026-12-14T23:00:00Z`) | −39.3 % / +111.2 % | 3.4769 |

**The band that governs AC7's comparison is therefore −19.9 % / +95.2 % around 1 029 336 441 B/day**, with the context set as the outer envelope. The old band's centre (`2 286 469 820 B`, §3.0) sits **above every window in the current regime** — the band was not merely mis-centred, it was centred on a traffic level that no longer exists.

**Which figure is the band's edge.** The band's two edges are the governing set's **exact extremes** — **`824 259 229 B`** (low, `2026-12-15T14:00:00Z`) and **`2 009 710 256 B`** (high, `2026-12-14T01:00:00Z`) — the same low edge finding 1 below already uses as its operative threshold. The rounded percentages in this paragraph are a **display of that band, not a second threshold**: read as a percentage of the median they give `824 498 489 B` and `2 009 264 733 B`, which are **239 260 B** and **445 523 B** away from the exact edges, so a threshold read off the rounded percentages would not be the band's edge. Every edge named in §5.5, §5.6 and §5.7 is the exact figure.

**The daily grid** (06:00Z-aligned, non-overlapping — context only, per rule 5):

| Window (UTC) | Day | Total | vs the four governing days' median |
| --- | --- | --- | --- |
| `2026-12-12T06:00Z` → `2026-12-13T06:00Z` | Sat | 606 050 559 B | pre-card-trigger regime |
| `2026-12-13T06:00Z` → `2026-12-14T06:00Z` | Sun | 1 504 496 731 B | pre-card-trigger regime |
| `2026-12-14T06:00Z` → `2026-12-15T06:00Z` | Mon | 1 566 292 640 B | +42.6 % |
| `2026-12-15T06:00Z` → `2026-12-16T06:00Z` | Tue | 1 157 853 757 B | +5.4 % |
| `2026-12-16T06:00Z` → `2026-12-17T06:00Z` | Wed | 1 039 386 061 B | −5.4 % |
| `2026-12-17T06:00Z` → `2026-12-18T06:00Z` | Thu | **943 272 665 B** (§5.2's before-window) | −14.1 % |

**Three findings that decide how the after-window may be read.**

**1. The before-window is already 8.4 % below the governing median** (943 272 665 B against 1 029 336 441 B) and 14.4 % above the governing set's own minimum. For the after-window to show a reduction that is outside the band, it must fall **below 824 259 229 B** — the lowest 24-hour total any comparable window has produced in this regime.

**2. The traffic was trending down on its own across the Mon→Thu span — and §5.7's finding 1 has since refuted that projection by measurement.** The governing days fall **−26.1 %, −10.2 %, −9.2 %** day over day (Mon → Tue → Wed → Thu), a linear slope of **−198.8 MB/day (−18.1 % of the median per day)**. Extrapolating the last observed rate alone: **one day after §5.2's before-window the daily total is ≈856 MB** (inside the band), **two days ≈778 MB** and **three days ≈706 MB** — both **below the band's low edge**. That extrapolation was this section's forecast for the after-window: it would have placed the after-window **inside** the band (no attributable reduction) or **outside** it having inherited the traffic's own decline (a reduction this change did not cause). §5.7 has now measured **each** of the three projected days against **its own** window, and each one refuted the projection: the **first** day (Friday `2026-12-18T06:00Z → 2026-12-19T06:00Z`) measured **1 283 755 911 B — +50.0 % above the 856 MB point**; the **second** day (Saturday `2026-12-19T06:00Z → 2026-12-20T06:00Z`) measured **1 947 182 066 B — +127.5 % above the same 856 MB point**; and the **third** day (Sunday `2026-12-20T06:00Z → 2026-12-21T06:00Z`) measured **1 536 852 640 B — +117.7 % above the 706 MB point** (2.1768× it). The traffic rose on all three: the projection's direction is wrong. The weekly cycle is a second, unresolved confound on the same axis: the span contains exactly one Saturday (`2026-12-12`, **606 050 559 B** — 38.6 % of the governing median, the lowest daily total in the span) and no second Saturday, so **a weekly cycle cannot yet be separated from the trend with the data that exists**.

**The arm is restated, not retired, and it is no longer published as a live expectation.** Three things follow, and they are why the numbers above stay in this document verbatim:

- **It is the record of what was projected, and when.** The slope, the three points and the conclusion drawn from them were fixed on the Mon→Thu span, before the Friday and Saturday points closed and before the after-window existed. The numbers are not wrong about that span; they are wrong about what followed it.
- **It is not a forecast for any later window.** No reading may treat the three points as an expectation: §5.7 measured the first day after the before-window at +50.0 % against the 856 MB point, the second at +127.5 % against the same point, and the third at +117.7 % against the 706 MB point, and the traffic rose on all three. The trend's live referent for any window read from here is §5.7's **measured** points, not this section's extrapolated ones.
- **It is retained so that §5.6's second branch keeps its referent.** §5.6's second branch — *"outside the band but inside the trend's projection"* → "no reduction attributable" — tests the after-window against this arm. Deleting the arm would leave that branch with nothing to test and would silently promote the third branch (*"reduction attributable to the change"*, still subject to R3's shape condition) for any outcome the arm would have caught. **That is a change to the rule's behaviour, so it is Quinn's decision, not a cleanup:** the arm stays, labelled.

**3. The shape noise is far larger than the old band assumed.** Across the four governing days, the per-hour-of-day maximum/minimum ratio has a **median of 9.31×** and a maximum of **122.85×** (the `13:00Z` hour), against the **2.0737×** matched-hour ratio §3.0 recorded for the old regime. §3.0's rule — "a level difference partly cancels between two full 24-hour windows; a shape difference does not" — bites far harder in this regime than in the one the band was measured in.

**What this means for AC7's A/B, stated before the after-window exists.** Under §5.4's rule and §3.2's rule (raw comparison; no trend adjustment unless a ruling says so), the A/B as designed cannot attribute a reduction to the compact projection: it is either inside the band (nothing to attribute) or outside it for a reason the change did not cause (the trend, and possibly the week). **This is a method question, and it needs a ruling before the after-window is read** — the same ordering §3.0 imposes on the window itself. The readings available are:

- **R1 — scope.** Is AC7's 10 GB/month ceiling about the project-wide transfer or about the automation clients' reads? (§5.3 fact 1; the project-wide window is already 2.83× the ceiling, so it cannot be the latter.)
- **R2 — band.** Confirm that the governing band is the post-`2026-12-14T00:34:42Z` set (−19.9 % / +95.2 % around 1 029 336 441 B/day) and that the old band is retired for this task; and rule on the trend: raw comparison against the band, a trend-adjusted baseline against the measured slope (−198.8 MB/day, and the Friday/Saturday points once they close), or AC7's A/B recorded as **inconclusive by design** with the band, the trend and the shape ratio as its evidence.
- **R3 — separability.** With the matched-hour shape ratio at 9.31× (median) and a −9 %/day trend in the same regime, is any pre/post reduction attributable to the client migration at all? If not, AC7's deliverable is the ceiling check and the measured band, and the A/B is recorded as a method that cannot answer the question it was written to answer.

**The next read is bounded and before the merge.** Friday's and Saturday's daily windows close at `2026-12-19T06:00:00Z` and `2026-12-20T06:00:00Z` — before the merge can plausibly happen (it waits on Quinn's approval of this PR; AC7's after-window is necessarily post-merge and does **not** gate the merge — §5.6, condition 2), and the `2026-12-18T12:00:00Z` expiry takes the oldest buckets of this series with it, so the series is retained verbatim in §5.4's block rather than left to be re-read. Reading those two windows adds the week's second Saturday and separates the weekly cycle from the trend, which is the measurement R2's trend-adjusted option would need.

**What this section does not do.** It does not fill the after-row, does not touch the `Task writes` cell, does not claim AC7's checkbox (Tom's and QA's gate at acceptance), and does not alter §3, §3.3 or §5.1–§5.3. It states one more thing that the record now holds and that no earlier section could: **the before-window cannot be compared against a band measured before the conditional-read work reached production.** That band is retired here, on measurement, not on opinion.

### 5.6 The three rulings on the record — R1 (scope), R2 (band and trend), R3 (separability)

**Ruling source.** Quinn's review on [#1246](https://github.com/Stoffer-Industries/sindustries/pull/1246#pullrequestreview-6406336255), submitted **`2026-12-18T07:22:45Z`** against head `66143df0`. This section lands the three rulings in the record so the doc is self-contained; the review is the governing text, and where this section paraphrases it, the review governs.

The ruling fixes the **method**, before the after-window is read. It does **not** tick AC7 (Tom's and QA's gate at acceptance), and it is **not** an approval of this PR — #1246 remains a draft with 7/7 ACs unchecked; per the merge contract the approval lands when the ACs are implemented and verified and the PR is out of draft.

#### R1 — the ceiling is the project-wide transfer

AC7 fixes its own comparison basis: "at or below 10 GB per month (from 30 GB/month measured 2026-12-16)". The 30 GB/month baseline is a **project-wide** number read from the project counter; there is no client-attributed baseline in existence, before or after, so a client-scoped ceiling has nothing to be compared against. Re-scoping the ceiling now — after the pre-change window has been read — is the move §5.3 rules out in the other direction: a scope settled after the after-window's number is visible is a scope chosen to fit the number. The brain spec's own intent (quoted in the tech design) is project-wide arithmetic too: "production Neon egress … falls from ~30 GB/month to at or below 10 GB/month".

**Ruled:** the ceiling is checked against the **project-wide 24-hour window number** — §5.2's before-window, `943 272 665 B / 24 h ⇒ 28 298 179 950 B/month` = **28.298 GB/month**.

Two consequences, stated now so they are not a surprise later:

1. On the project's own arithmetic the before-window is already **2.83×** the ceiling, and AC6 requires the board's route to be byte-for-byte unchanged — so a project-wide pass at ≤ 10 GB/month needs this change alone to cut project-wide egress by **≥ 64.6 %**. If the after-window lands above 10 GB/month, **AC7 fails the ceiling check**, and the numbers say why. The change gets no credit for the traffic's own decline (§5.5 finding 2), and no credit for the board's traffic it never touched.
2. **A client-scoped claim is out of scope for this task.** "The automation clients' reads fall below 10 GB/month" needs its own pre-change, client-attributed baseline. The counter has no per-client attribution, so that baseline cannot be reconstructed after the merge — it would have to be captured before the change lands, in a separate measurement with its own before-window. Recorded here as a **gap**, not as an AC7 rewrite.

#### R2 — the re-anchored band governs; the reading is raw; the trend is a confound check

- **Confirmed:** the governing band for this task is the post-`2026-12-14T00:34:42Z` set — **−19.9 % / +95.2 % around 1 029 336 441 B/day** (78 adjacent 24-hour windows). The old **−25.6 % / +29.5 %** band is **retired for this task**: it was measured in a regime that no longer exists (the conditional-read work reached production `2026-12-11` and `2026-12-14`), and §5.3's fact 2 is the evidence for retiring it on measurement, not on opinion. §3, §3.3 and §5.1–§5.3 are untouched by this ruling.
- **Ruled: raw comparison against that band.** No trend-adjusted baseline. A trend-adjusted baseline fits a second model (a slope over four governing days) to the same series that reports the trend, while the weekly cycle is still unresolved — one Saturday (`2026-12-12`, `606 050 559 B`) is in the span and the second closes `2026-12-20T06:00:00Z`. §3.2 stands unchanged: the raw comparison is the one reported, the write-mix-normalised ratio is reported beside it and never replaces it on its own.
- **The trend is a confound check on attribution, not an adjustment to the baseline.** The baseline stays the before-window (`943 272 665 B`). The measured slope (−198.8 MB/day, plus Friday's and Saturday's points when they close) is used for exactly one question: *would the after-window have fallen this far anyway?* The verdict language is therefore fixed **before** the number exists:
  - after-window **inside** the band → **"no reduction attributable"** (not "no change");
  - after-window **outside** the band but **inside** the trend's projection → **"no reduction attributable"** — the fall is the traffic's own;
  - **The second branch's referent must be a projection derived for the window being read and recorded by name in this record.** The published trend arm is a forecast the record has already refuted (§5.5's restatement), and no phase-matched live projection is on record for any window: with no named projection for the window being read, the branch's conservative default governs — **"no reduction attributable"** — for every outcome the branch would otherwise have caught, and the record names the referent it used rather than leaving the branch to be read as if the arm still held;
  - after-window **outside** the band **and** outside the trend's projection → **"reduction attributable to the change"**, subject to R3's shape condition;
  - **after-window ABOVE the band's upper edge → "no reduction attributable"** — added `2026-12-20T11:03Z` (UTC), before the after-window's sanctioned read at `2026-12-20T19:00:00Z` (that read has since moved to `2026-12-21T19:00:01Z`, with the after-window's ruling of `2026-12-21T08:21:42Z` and the block amendment of this commit), from Quinn's review on [#1278](https://github.com/Stoffer-Industries/sindustries/pull/1278#pullrequestreview-6429645325) (`2026-12-20T10:24:59Z`), which governs this branch. **The threshold this branch tests is the band's exact upper edge, `2 009 710 256 B`** (the governing set's own maximum, §5.5's table) — not the rounded `+95.2 %` of the median, which reads `2 009 264 733 B` and is **445 523 B** lower; the band's exact lower edge is `824 259 229 B`. Naming the exact edges fixes which number the branch compares against and changes no branch's outcome for the window QA has measured. *(Threshold named `2026-12-21`, from QA pass 261 on `feb028e2`; determinacy only — the branch, its precedence and its verdict are unchanged.)* **This branch takes precedence over the third branch above.** The third branch is conditioned on a reduction existing — it answers *"would the after-window have fallen this far anyway?"* and therefore presupposes a fall — so it cannot reach an after-window that rose. The gap was raised in §5.7's item 4 and accepted there *as raised, not settled*; it is settled here. A rise is not a reduction: there is no reduction for the change to be credited with, and none for the traffic to be blamed with, so the verdict is **"no reduction attributable"** — the conservative reading Quinn confirmed (*"a rise is not a reduction, so 'no reduction attributable' stands for any outcome above the band"*). Three consequences, fixed here before the number exists:
    1. **No attribution of the rise to the change.** R3's three conditions are not met by a rise, and its shape condition is not met by definition — a shape change is never attributable to this change — so the rise is recorded with the band, the trend and the shape ratio as its evidence, and is not attributed to the client migration without separate evidence.
    2. **The ceiling check is unaffected.** R1's check is a level check and is independent of the A/B's attribution question: the after-window's 24-hour total is projected to a month figure and compared against the 10 GB/month ceiling. Being outside the band is not a ceiling pass — the band is not a ceiling.
    3. **"Not attributable by design" still governs when the rise cannot be separated.** If the weekly cycle and the trend cannot be separated for the after-window, the A/B is recorded as **not attributable by design**, exactly as R2 already rules for that case, and it must not be re-labelled once the number is visible.
  - **Why the branch is needed rather than left implicit.** §5.5's published trend projection for the after-window's date sits *below* the band's lower edge, so an above-band outcome is necessarily outside that projection as well — mechanically the third branch would catch it and mis-label a rise as "reduction attributable to the change". §5.7's finding 1 has already refuted that projection's direction (Saturday measured 127.5 % above it), which is a second reason not to let the branch's outcome depend on it.
- **"Inconclusive by design" is ruled out as a verdict and in as a possible record.** If Friday/Saturday do not separate the weekly cycle from the trend, the A/B is recorded as **not attributable by design**, with the band, the trend and the shape ratio as its evidence. That recording *is* a legitimate AC7 outcome ("with the method recorded"); it is not a failure to deliver, and it must not be re-labelled once the number is visible.

#### R3 — separability: no. In the current regime this A/B is not an attribution instrument

The matched-hour shape ratio is **9.31× median / 122.85× max** against the old regime's 2.0737×, and the regime carries a **−9 %/day** level trend. §3.0's own rule — "a level difference partly cancels between two full 24-hour windows; a shape difference does not" — bites far harder here than in the regime the band was measured in, and the trend means the expected level falls by ~18 %/day with no change at all.

**Ruled:** a pre/post reduction is **not attributable** to the client migration on this data, unless the after-window satisfies **all three**:

1. outside the re-anchored band;
2. outside the trend's projection extended to the after-window's date;
3. **matched-hour shape ratio within the old regime's 2.0737×** — a shape change is never attributable to this change.

**Consequence for AC7's deliverable:** AC7's evidence is the **ceiling check (R1) + the recorded method and its limits (this ruling)**, with the A/B recorded as not attributable unless all three conditions hold. The ceiling check is a level check and is independent of the A/B's attribution question.

#### Three conditions on the record itself

1. **§5.6 does not exist yet** — it does now: this section. §5.5 said the merge was "still waiting on §5.6's approval", which was a dangling cross-reference, because the doc had no §5.6. It exists now and carries the three rulings, so the record is self-contained. §5.5's forward reference is corrected in the same commit to point at what actually gates the merge (Quinn's approval of this PR), not at a section that did not exist.
2. **AC7's after-window is necessarily post-merge, so AC7 cannot gate #1246's merge.** AC7 measures "a closed 24-hour window **after the change**", and the change cannot be in production before it merges. The merge order (#1246 → verify `_comment_facts` on the canonical checkout → retarget #1247/#1248/#1249 to `main` → merge each) is therefore **not** blocked by AC7's after-window. **AC7's checkbox stays open through the merge and is verified at acceptance** — that gate is Tom's and QA's per §5.3, not this review's. This section does not tick AC7.
3. **The design artefact is unchanged, so the approval binding still holds.** Verified at head `66143df0`: the tech-design doc `docs/specs/agent-compact-task-reads-tech-design.md` is blob `e43d5fb6` — the same blob the `tech_design` approval was re-bound to at `2026-12-18T06:20:15Z` (bound to #1246 head `a35f9460` / doc `e43d5fb6`, and #1247 head `3f80e8fb` / doc `8fee21a1`). #1247's doc blob `8fee21a1` is unchanged at head `3f80e8fb`; #1248 and #1249 carry `e43d5fb6`. The two commits since the binding (`0214c335`, `66143df0`) touched only `docs/ops/tasks-neon-egress-measurement.md`.

#### The deadline this ruling inherits

The re-anchored band is computed from a series whose oldest buckets expire at `2026-12-18T12:00:00Z`. The series is retained verbatim in §5.4's block, so the band's basis survives; but the **after-window** must still be read from the live history before it rolls, and the two daily windows that close `2026-12-19T06:00:00Z` and `2026-12-20T06:00:00Z` are what separate the weekly cycle from the trend. **If the merge slips past `2026-12-20T06:00:00Z`, the trend-vs-cycle separation R2's attribution branch needs is gone and the A/B is "not attributable by design" by default** — so the order matters, not just the verdicts.

**What this section does not do.** It does not fill the after-row, does not tick AC7's checkbox, does not change §3, §3.3, §5.1–§5.3, and does not alter the band §5.4's rule produced — it confirms that band and retires the old one by ruling. It changes nothing that has already been measured.
### 5.7 The Friday, Saturday and Sunday points — Friday and Saturday read at `2026-12-20T09:32Z`, Sunday measured by QA, read before the after-window was measured (the after-window's verdict is §5.8)

**Why this read, and why now.** §5.5's finding 2 named the trend as the confound R2's attribution branch would have to rule on, and named the two daily windows that separate the weekly cycle from it: Friday's and Saturday's, closing `2026-12-19T06:00:00Z` and `2026-12-20T06:00:00Z`. Both are closed, and both are read here — **before the after-window exists**, so the confound arm is an observation rather than a projection picked after the number is visible (§3.0's ordering rule, applied to the trend rather than to the window). §5.6's "deadline this ruling inherits" says the separation "is gone" if it is not taken by `2026-12-20T06:00:00Z`; it is taken now, inside that bound.

**The reads.** Same tool, route, metric, granularity and assertions as §5.4's and §5.2's reads (`scripts/read-neon-egress-window.mjs --expect-buckets 24 --counter --json`). **The third point.** The Sunday row is **QA's measurement**, not this section's read: QA measured Sunday `2026-12-20T06:00Z → 2026-12-21T06:00Z` = **1 536 852 640 B** and reported it on the task at `2026-12-21T08:19:59Z` (QA pass 269). This section's own read covers Friday and Saturday only, and it is recorded here so that **each measured point is attached to its own window** — a referent correction, with no figure, edge, branch or verdict moved. Each read exited **0** with empty stderr, returned **24** buckets with `dropped_partial_tail` **0**, `private_network_transfer_bytes` **0** in every bucket, a first `timeframe_start` equal to the window start, a last `timeframe_end` equal to the window end, and a series sum equal to the reported total. The cumulative counter answered this time — it answered **HTTP 429** at §5.2's read — at `data_transfer_bytes` **18 651 313 575 B** as of `2026-12-20T09:32:48Z`.

| Window (UTC, 06:00Z-aligned) | Day | `data_transfer_bytes` | vs Thu 12-17 | vs the previous measured day | Projected month (× 30) |
| --- | --- | --- | --- | --- | --- |
| `2026-12-18T06:00Z` → `2026-12-19T06:00Z` | Fri | **1 283 755 911 B** | **+36.1 %** | — | 38.51 GB/month |
| `2026-12-19T06:00Z` → `2026-12-20T06:00Z` | Sat | **1 947 182 066 B** | **+106.4 %** | **+51.7 %** | 58.42 GB/month |
| `2026-12-20T06:00Z` → `2026-12-21T06:00Z` | Sun | **1 536 852 640 B** | **+62.9 %** | **−21.1 %** | 46.11 GB/month |

Thursday 12-17 (`2026-12-17T06:00Z` → `2026-12-18T06:00Z`) is §5.2's before-window, `943 272 665 B`. Saturday's ratio against Thursday is **+106.43 %** at full precision and is shown as **+106.4 %**; the earlier `+106.5 %` was taken from the rounded GB figures and is corrected here (Quinn's non-blocking nit on #1278) — no figure, threshold or verdict changes with it. The two windows sit on either side of the change: Friday's window contains the recorded deploy instant `2026-12-18T19:08:12Z` (13 h 08 m 12 s of pre-change traffic, then 10 h 51 m 48 s of post-change traffic), and Saturday's window is wholly post-change.

**1. The published trend projection is refuted, and in the opposite direction.** §5.5's finding 2 extrapolated the Mon→Thu slope (−198.8 MB/day) to **≈856 MB / 778 MB / 706 MB** for the three days after the before-window, and QA's correction already flagged Friday's **+36.1 %** as contradicting it. The Saturday point closes the arm: the **second** day after the before-window actually measured **1 947 182 066 B — 127.5 % above the 856 MB projection**; the **first** day (Friday) measured **1 283 755 911 B — +50.0 % above the same projection**; and the **third** day (Sunday) measured **1 536 852 640 B — +117.7 % above the 706 MB projection**. The traffic did not fall on any of them; it rose, and the projection's direction is wrong. Against the governing median (`1 029 336 441 B`) Saturday is **+89.2 %**, which is inside the band's upper edge (+95.2 %) and below the governing set's own maximum (`2 009 710 256 B`) — so the band's *spread* still describes the traffic, and the *trend* arm does not.

**2. There is no stable weekly signature at the Saturday offset.** §5.5's finding 2 could not separate the weekly cycle from the trend because the span held exactly one Saturday (`2026-12-12`, `606 050 559 B` — the lowest daily total in the span). There is now a second Saturday, and it is **3.21× the first** (`1 947 182 066 B` vs `606 050 559 B`, **+221.3 %**). So the low `2026-12-12` Saturday was not a repeatable Saturday effect. What this does **not** do is attribute the difference to the week: the first Saturday is pre-change and the second is wholly post-change, so the change sits between them, and the two differ in the week *and* in the regime. The fact on the record is that the regime moved **up** across the change; which of the two moved it is not established here, and §5.6's R3 already rules attribution out on the shape-and-level grounds.

**3. The superseded window's closed leg — and why the ceiling verdict does not rest on it.** R1 fixes the ceiling as project-wide, so 10 GB/month is **333 333 333 B/day**. Eleven of the hours of the window §5.1's derivation used to name — `[2026-12-19T19:00Z → 2026-12-20T19:00Z]` — are closed and were read as part of Saturday's series:

- `2026-12-19T19:00Z` → `2026-12-20T06:00Z` = **902 539 103 B over 11 hours** (the hours `19:00Z` … `05:00Z`, each retained in the read's own `series`).

That closed leg alone is **2.71×** the entire daily allowance, so that window's **minimum possible** total — its remaining 13 hours at zero — is `902 539 103 B`, a **27.08 GB/month** projection. **No completion of the remaining hours can bring the window inside the ceiling.** If the remaining 13 hours merely match Saturday's same-clock mean (`81 132 586 B/h`), the window totals ≈`1 957 262 722 B` = **58.72 GB/month**. The before-window already projected `28 298 179 950 B` = **28.298 GB/month**, 2.83× the ceiling (§5.3 fact 1; R1's first consequence).

This is not a window read and is not offered as one: §5.1's **ruling** now governs the window, `read-neon-egress-window.mjs` refuses the ruled window before `2026-12-21T19:00:00Z`, and the sanctioned read of the full 24 hours happens then. The 11 closed hours are an observation from the retained Saturday series, and they are enough to fix what that window could still become. **What they are no longer is the after-window's closed leg:** those hours belong to the window the admissibility checker refuses, on the unmatched projection starts in its hours `2026-12-19T22:00Z` and `2026-12-20T04:00Z`, and the after-window is now ruled as `[2026-12-20T19:00Z → 2026-12-21T19:00Z]`, none of which can be read before it closes. **The ceiling verdict therefore does not rest on this leg.** R1's floor is carried by the before window alone — `28 298 179 950 B` = **28.298 GB/month**, **2.83×** the ceiling (§5.3 fact 1; R1's first consequence) — and that holds whichever after-window is used; the after-window's own ceiling check is re-derived from the ruled window once it closes, against §5.5's band. Every figure above is unchanged: only the window those hours belong to has moved.

**4. A gap in R2's verdict table, raised and not settled here.** R2 fixes three verdicts: inside the band → "no reduction attributable"; outside the band but inside the trend's projection → "no reduction attributable"; outside the band **and** outside the trend's projection → "reduction attributable to the change". That third branch is conditioned on a reduction existing, and it does not cover an after-window that lands **above** the band — which the observed trajectory now makes the likely case, since Saturday's daily total is 2.71× the ceiling's daily allowance and +89.2 % over the governing median. A rise is not a reduction, so no branch of R2 grants attribution for one, and the conservative reading — "no reduction attributable" — holds for any rise. This is **not** a re-ruling: §5.6 says the review governs, so the gap is raised here for the record and for Quinn to close. **Closed.** Quinn's review on #1278 (`2026-12-20T10:24:59Z`) accepted the gap *as raised, not settled* and asked for the explicit branch as a separate edit to the spec; that branch is now in §5.6's verdict table. Nothing in this section's measurement changes.

**5. One observation on the deploy hour, recorded because it is in the data.** Friday's highest hour is `2026-12-18T19:00:00Z` at **123 891 307 B** — **3.5×** the mean of the hours either side (`39 023 599 B` at `18:00Z`, `31 708 006 B` at `20:00Z`) — and it is the hour that contains the recorded deploy instant. A deploy-driven burst and the fleet's re-reads after a restart are both consistent with that hour, and neither is evidence about the projection itself; the counter is project-wide and the change shrinks only the automation clients' task-detail reads (§5.3 fact 1). It is recorded because the shape of Friday's window is part of the record the after-window will be compared against.

**What this section does not do.** It does not fill the after-row, does not tick AC7, does not read the after-window, does not change the band, the ruling, §3, §3.3 or §5.1–§5.6, and does not alter any earlier measurement. It does not touch AC6's egress half, whose window still needs board traffic that §4.8's method cannot manufacture — that half waits on the task write-actor dimension (task `0255a572-7c11-405c-8179-0193a8727ab2`). It claims no acceptance criterion: AC7's checkbox is Tom's and QA's gate at acceptance, and this section is evidence for them, not a verdict from anyone.

### 5.8 The after-window's verdict — the ceiling check (R1) and the A/B (R2), against the ruled window

**Why this section exists.** §5.4 fixed how the band is re-anchored, §5.5 fixed the band and the three readings the method needed, §5.6 fixed the three rulings, and §5.7 measured the three points that test the trend — **all of it before the after-window existed**, so that nothing about the method could be chosen to fit the number. The number now exists, and the verdict table the method carries has to be applied to it. This section applies it and records what it returns. **It does not tick AC7** — that checkbox is Tom's and QA's gate at acceptance (§5.3, §5.6 condition 2) — and it re-opens no ruling.

**The measured window.** §5.2's after row, written by the fill from the read's own output: window **`2026-12-20T19:00:00Z → 2026-12-21T19:00:00Z`** — the window RULED in §5.1's `ruled-window: feb028e2-after` block, not one derived at read time — **`data_transfer_bytes` 1 913 775 456 B**, 24 observed hours, `dropped_partial_tail` 0, `private_network_transfer_bytes` 0 in every bucket, the series sum equal to the reported total, and the read taken at `2026-12-21T19:00:02Z` — 2 s after the window closed — with the read's own `ruled_window` naming the block it came from. The write-mix snapshot was taken at `2026-12-21T19:34:09Z`, **+0 h 34 m 9 s after close, the before row's exact lag**, so the two rows' task-write counts are comparable like for like; the verification read at that same instant found the window **IDENTICAL** (24 buckets compared, 0 bucket diffs, `same_totals true`), so the armed read stands. The window's admissibility is `admissible true`, with `completedRunCount` 173 and `omissionCountTotal` 0.

**The number is INSIDE the band.** §5.5's band edges are the governing set's exact extremes: **`824 259 229 B`** (low) and **`2 009 710 256 B`** (high), around a median of `1 029 336 441 B/day`. The measured `1 913 775 456 B` sits **inside** the band — **1 089 516 227 B above the low edge** and **95 934 800 B below the high edge** — and is **+85.9 %** against the governing median, inside the band's `+95.2 %` upper spread.

**The branch that fires is R2's first one.** §5.6's verdict table, walked against this number:

| Branch (§5.6, R2) | Its condition | This window | The verdict it yields |
| --- | --- | --- | --- |
| 1 | after-window **inside** the band | **INSIDE** — 95 934 800 B below the upper edge | **"no reduction attributable"** ← **fires** |
| 2 | outside the band, inside the trend's projection | not reached | ("no reduction attributable" — and R2's conservative default, no named projection being on record for this window, is the same verdict) |
| 3 | outside the band **and** outside the trend's projection | **cannot fire** — the number is inside the band | ("reduction attributable to the change", subject to R3's shape condition) |
| 4 | **above** the band's upper edge | does not fire — the number is 95 934 800 B *below* the edge | ("no reduction attributable") |

**Every branch that can reach this number returns the same verdict: "no reduction attributable".** Branch 3 is the only branch that could have returned anything else, and it cannot fire for two independent reasons: the number is inside the band, and R3's third condition fails on the measurement anyway (below).

**The write-mix normalisation, reported beside the raw comparison and never replacing it.** §3.2's rule and R2 both require the raw comparison to be the one reported, with the normalised ratio beside it. The raw comparison is **+102.9 %** — `1 913 775 456 B` against the before row's `943 272 665 B`, a rise, not a fall. The write-mix-normalised ratio is **−6.4 %**: `1 913 775 456 B / 13 tasks = 147 213 497 B` per touched task, against `943 272 665 B / 6 tasks = 157 212 111 B` per touched task. **The write mix is not material here, and the verdict does not turn on it:** scaled to the before row's write mix the after-window's total is `883 280 980 B`, which is **also inside** the band — 59 021 751 B above the low edge — so the raw and the normalised figures both return "inside the band" and therefore the same verdict. The one ambiguity the method carries (§3.2's "materially") does not change the answer.

**R3's third condition, measured: the shape moved.** The matched-hour block §3.0 used for the old regime's `2.0737×` figure — `08:00Z → 16:00Z` — measures `500 278 722 B` after against `169 755 192 B` before: **`2.9471×`**, beyond the old regime's `2.0737×` and so **not** within it. Across the 24 matched hours the after/before ratio runs from `0.3991×` (`17:00Z`) to `101.1359×` (`13:00Z`), median `1.8252×`. A shape change is never attributable to this change (R3), so even a branch-3 outcome could not have carried "reduction attributable to the change".

**The ceiling check (R1) — a level check, and it FAILS.** R1 fixed the ceiling as the project-wide transfer: 10 GB/month = `333 333 333 B/day`. The measured window projects to **`57 413 263 680 B` = 57.413 GB/month**, which is **5.74×** the ceiling. **AC7's ceiling check fails on the measured window.** It also failed on the before-window — `943 272 665 B / 24 h ⇒ 28 298 179 950 B/month` = **28.298 GB/month**, 2.83× the ceiling — so the ceiling as written was already out of reach for this change alone before it landed (R1's first consequence: a pass at ≤ 10 GB/month needs this change to cut project-wide egress by **≥ 64.6 %**).

**The traffic is spread, not one burst.** 21 of the 24 hours carry 1.5 %–6.9 % of the window; the lightest hour (`2026-12-20T22:00:00Z`) is 1.48 % and the two heaviest (`2026-12-21T17:00:00Z`, `2026-12-21T18:00:00Z`) are 8.91 % and 12.83 %. And the after-window's 11 hours that overlap QA's Sunday daily window (`2026-12-20T06:00Z → 2026-12-21T06:00Z` = `1 536 852 640 B`) sum to `845 633 326 B`, leaving `691 219 314 B` for Sunday's own `06:00Z → 19:00Z` block; the after-window's matching `06:00Z → 19:00Z` block on the next day is `1 068 142 130 B` — **1.55× the same clock block the day before**. The rise is a level shift across the window, not an hour.

**The rise is recorded, not attributed.** The after-window is 2.03× the before-window, and §5.7's three measured points show the traffic already rising in the days around the change (Friday `+36.1 %`, Saturday `+106.4 %`, Sunday `+62.9 %` against the before-window) — the day containing the deploy instant was already `+36.1 %` above the before-window with 13 of its 24 hours carrying no change at all. **None of that attributes the rise to the change, and none of it excuses it** (R2's first consequence): the rise is recorded with the band, the trend and the shape ratio as its evidence, and no attribution is made in either direction on this data.

**Two qualifications, and neither is a verdict.** (1) The instrument measures **all** public egress from the Neon project, not only the task-read path the change targets. That is the right measurement of the thing R1's ceiling names — the ceiling is project-wide — but it means the *delta* cannot be attributed to the change without a window that separates the two; §5.3's fact 1 already recorded that the project-wide window cannot measure the agent-driven subset on its own. (2) The window was an unusually busy period in the workspace (620 task rows listed at the count, 173 projection runs in the ledger), so the after-window is not a representative sample of ordinary traffic. **The ceiling check is a level check on the window that was read; these qualifications bear on attribution and representativeness, not on the level.**

**The verdict, stated.** The A/B is recorded as **"no reduction attributable"** — the after-window is inside the band, so no reduction is attributable to the compact projection on this data; the traffic rose 102.9 % raw and fell 6.4 % on the write-mix-normalised ratio, and both figures sit inside the band, so the answer does not move. **The ceiling check fails: 57.413 GB/month against AC7's 10 GB/month — 5.74× over.**

**What this section does not do.** It does not tick AC7 — that checkbox is Tom's and QA's gate at acceptance (§5.3, §5.6 condition 2) — and it does not write AC6, task state, approvals, gates or attention owners. It does not change the band, the rulings, the ruled window, any measurement, or §3, §3.3 and §5.1–§5.7. It does not re-open R1, R2 or R3; where the method was ambiguous it records the ambiguity rather than resolving it by this section. It does not claim the change caused the rise, and it does not claim the change prevented a larger rise. It claims no acceptance criterion: AC7's checkbox is Tom's and QA's gate at acceptance, and this section is evidence for them, as §5.7 said of itself.
