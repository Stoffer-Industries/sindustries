# AC5 differential — compact projection vs detail hydration

Task `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c` — *Compact task reads for
automation clients (agent-driven Neon egress)*.

**Verdict: IDENTICAL — measured on the live path.** For every task in the
production task set, every gate verdict computed from the **detail** payload
is identical to the verdict computed from the **compact workflow projection**
payload. Zero mismatches across four gates, zero fetch errors, zero
omissions.

**Scope of this document.** It closes **AC5**'s differential — the gate
verdicts are unchanged, and that verdict is sound. It also measures **AC1**
and **AC2**, and — in the behavioural run below — **AC3** and **AC4**.
**AC1's reading is now positive**: the compact projection no
longer carries tech-design comment prose — the trim shipped in PR #1251
(`1b7b737d`) reached production on `2026-12-18T19:08:12Z`, and a live
measurement of the same population finds **0 B** of comment prose in the
compact payload. **AC2's reading is still negative**: 6 of 62 tasks clear the
10x size bar and the aggregate is **6.27x at Run 3's instant
(`2026-12-18T19:34:39Z`)**. Both readings are measured below,
with the population; the pre-trim measurement is retained as the dated record
of what the trim removed. **The aggregate is a dated reading, not a standing
number**: the detail side of the ratio carries the comment trail and the
compact side does not, so the ratio rises as comments land. The same 62-task
population read live at `2026-12-19T04:07:59Z` is **6.58x** — 2,514,916 B of
detail against **381,945 B** of projection — and again live at
`2026-12-19T07:59:58Z` at **6.72x** — 2,564,962 B of detail against the same
**381,945 B** of projection, the compact side unchanged to the byte across both
reads — so every reading below is stated with its instant.

This is the AC5 differential the tech design names
(`docs/specs/agent-compact-task-reads-tech-design.md`, slice 2 verification):
*"a differential run of the readers over the production task set, before and
after, must produce identical verdicts (AC5) and identical classification
output"*. AC5 names **all three** readers — the queue reader, the
pending-approval scanner, and the slice-3 linked-PR/delivery-fact reader — so
the run happens at three reader levels, not one.

**This document records two runs, and the difference between them is the
point.**

| run | when | readers covered | hydration path the client took | admissible as AC5 evidence |
|---|---|---|---|---|
| **Run 1** | 2026-12-18, pre-deploy (server `016e8e84`) | queue reader only (54 tasks) | legacy projection — 61/61 on the union set | **no** — the client was not taking the path being measured |
| **Run 2** | 2026-12-18T13:29:40Z, post-deploy (server `74867519`) | queue reader + pending-approval scanner + slice-3 fact reader | 61/61 **structured facts** | **yes** |
| **Run 3** | 2026-12-18T19:34:39Z, post-trim (server `1b7b737d`) | queue reader + pending-approval scanner + slice-3 fact reader | 62/62 **structured facts** | **yes** |

Run 3 is Run 2 on the **trim build** — the same three readers, the same own
dispatch, the same admissibility trigger — and it is where the AC1 and AC2
readings are taken. Run 2 is retained as the pre-trim record.

**Run 3 carries one instant: `2026-12-18T19:34:39Z`** — the `measuredAt` of
the committed artefact that every Run 3 number below is read from. The
gate-verdict differential was dispatched in the same Run 3 window, on the same
build and the same 62-task population; its own anchor survives only in local
scratch, so it is not quoted as a second Run 3 instant.

Run 1 was correct and worthless: the compact route existed, but it did not yet
carry the derived facts, so both sides of the comparison walked the legacy
projection and the measurement proved nothing about the change. The trigger
for an admissible run is `projectionCarriesFacts > 0` on every compared task,
and that only became true when the slice-3 build reached production.

---

## Run 2 — production, pre-trim build (`74867519`), three readers

### Anchor

- Production tasks-api `version` = `74867519dbcf423f7224c937a719deda4f99887d`
  (`GET /health`), deployed **2026-12-18T13:09:16Z** — workflow run
  `50262289586` (`completed` / `success`), deployment `8663581099`
  (sha `74867519`, ref `main`, env `production`).
- `git merge-base --is-ancestor fb5145be 74867519` → **TRUE** — slice 3(a)
  ("ship the compact projection's structured facts") is in production.
- Measurement checkout: the canonical workspace checkout at head
  `9bc04b58` — i.e. the readers' **own dispatch**, not an emulation of it.

### Task set

Union of the queue reader's task set (54) and the slice-2 pending-approval
scanner's task set (61) = **61 tasks**; **61** compared; **0** fetch errors.
The scanner set is included precisely because the scanner reads a different
task population than the queue — an AC5 that only covers the queue's 54 tasks
would miss 7 tasks the scanner acts on.

### Result — four gates, zero mismatches

| gate | reader / comparison | before (detail) | after (projection) | mismatches |
|---|---|---|---|---|
| **R1** | queue classifier `classify_task()` over the queue set | `WAITING_EXTERNAL` 56 / `BLOCKED` 2 / `ACTIONABLE` 3 | `WAITING_EXTERNAL` 56 / `BLOCKED` 2 / `ACTIONABLE` 3 | **0** |
| **R2** | pending tech-design approval scanner | pending set `{0d017d05}` | pending set `{0d017d05}` | **0** |
| **R3** | slice-3 linked-PR set | 12 task ids | the same 12 task ids | **0** |
| **R4** | derived fact fields (`hasTechDesign`, `hasTechDesignWaiver`, `hasDeliveryMarker`, `deliveryUrls`, `reportsMissingDelivery`) | — | — | **0** |

R2 is not an emulation: the projection-side pending set equals the **real
scanner's own process output** (`pending_tech_design_approvals.py`, count 1,
same id), and the detail-side set equals it too.

R3 covers the case slice 3(c) changes — the linked-PR set now comes from a
projection **fact** rather than from parsing comment bodies, and it is
byte-identical to the detail-side set on all 12 tasks.

### Hydration evidence — the compact path *is* the path now

| measure | Run 1 (pre-deploy) | Run 2 (post-deploy) |
|---|---|---|
| tasks hydrated from the projection route | 61 | **61** |
| tasks that fell back to the detail route | 0 | **0** |
| client facts path — structured | 0 | **61** |
| client facts path — legacy projection | 61 | **0** |
| client facts path — detail thread | 0 | **0** |
| distinct input shapes (detail carries `comments`, projection does not) | 61 | **61** |

The Run 1 column is the pre-deploy hydration probe over the same 61-task union
set; Run 1's own verdict table (below) covered the queue's 54 tasks only.

Zero detail-route fallbacks and zero legacy-path clients are what make Run 2
evidence rather than a measurement of a side channel. `distinctInputShapes`
61/61 confirms the two sides are provably different documents, so identical
verdicts cannot be an artefact of both sides fetching the same payload.

### AC1 — the projection carries no comment *thread*, but `techDesignRef` still carries comment prose

The projection's key set (21 keys) contains **no comment-thread key**, and the
two `latest*Comment` fields are **fact objects**, not prose:
`latestDeliveryComment` and `latestProgressComment` each carry eight keys —
`{author, createdAt, deliveryUrls, id, kind, markerClass,
reportsMissingDelivery, updatedAt}` — **where the task has one**
(`0d017d05` has no delivery comment yet, so its `latestDeliveryComment` is
`null`). Neither carries a `text` key **at all**;
an earlier revision of this document reported "`text` length 0", which was a
defaulted value, not an empty field.

There is a **third** comment-derived field, and it is not prose-free:
`techDesignRef`. Its value is the tech-design **URL followed by the body of
the `[tech-design]` comment** — not the design document, the comment. Measured
over the whole 61-task set on production — the detail bytes are Run 2's, at
`2026-12-18T13:29:40Z` (post-deploy on the pre-trim build `74867519`), and
the `techDesignRef` split was measured live at `2026-12-18T18:29:33Z`:

| measure | value |
|---|---|
| tasks whose `techDesignRef` carries comment prose | **20 of 61** (19 URL + prose, 1 path + prose) |
| tasks whose `techDesignRef` is a URL only | 10 of 61 |
| tasks whose `techDesignRef` is a repo path and no URL | 1 of 61 (`5279b310`, and it carries prose too) |
| tasks with **no** `techDesignRef` at all | 31 of 61 |
| **total** | **61** |
| comment-prose bytes inside `techDesignRef`, all tasks | 81,081 B |
| share of all projection bytes that is comment prose | **17.6%** |

The four rows are mutually exclusive and sum to 61. An earlier revision of
this document published "41 of 61 is a URL only" and so counted the **31
tasks that have no `techDesignRef` at all** as if they carried a URL — the
same defect this document corrects (an absent field read as a present one),
carried into the fix. The 20 prose carriers are the 19 URL-carrying refs plus
the one path row, whose 371 B of prose the path rule counts.

**How the field is split — and the split this document used to use.** The
reference and the prose are separated by the **first HTTP(S) URL token** in
the value (trailing sentence punctuation `.,);` stripped); the prose is
everything left in the field after that token, stripped. Where the value
holds no URL at all, the leading single-token line is a repo path — a
pointer, not prose — and the prose is the remainder. An earlier revision of
this document split the field at the **first newline**, which is the modal
shape and mis-filed three rows:

| task | first-line split | corrected split |
|---|---|---|
| `89df92c8` | prose **0 B** — line 1 starts with a URL and carries 49 tokens, so the whole line was read as the reference | URL 32 B + prose **332 B** |
| `95545741` | "URL" column 371 B — line 1 is prose; the real URL sits at offset 2,216 | URL 59 B + prose **2,963 B** |
| `5279b310` | "URL" column 71 B — that 71 B is a **repo path**, not a URL | path 71 B + prose **371 B** |

On the same population the correction moves prose-carrying tasks **19 → 20**,
prose bytes **80,435 → 81,081 B** and the share **17.5% → 17.6%** of the
460,871 projection bytes. Every conclusion in this document survives it — the
prose is still the AC2 root cause, the trim is still necessary for AC1 and
still not sufficient for AC2 — but the counts and byte figures quoted below
are re-stated on the corrected split: of the 56 below-bar tasks, **37 carry
no prose and 19 do**; **14 sit in the 25–53% band and 5 outside it**.

Worked examples: `0d017d05` → URL 159 B + prose 7,290 B (41% of that task's
17,882 B projection); `e1fb80f5` → 148 B + 8,191 B (41% of 20,038 B);
`a40542a6` → 170 B + 8,544 B (34% of 25,190 B). The prose is the comment body
itself — `0d017d05`'s `techDesignRef` contains the comment's "**Measured this
pass (production, not carried forward).**" prose and names an earlier design
commit (`ba890d5e`, 16,780 B) than the current one on the branch (`953aa371`,
19,803 B).

**So AC1's "without receiving any comment text" clause is not met by
production as shipped.** The client *can* learn stage, owner, workflow gates,
dependency state, delivery-evidence presence, tech-design and
tech-design-waiver presence from the compact route without reading any
comment thread — but on 20 of 61 tasks it also receives the tech-design
comment body, embedded in a field whose name suggests a bare reference.

Closing it is a **server-side trim of `techDesignRef` to the URL**, which
changes the payload this document measures. The size numbers below are
therefore stated for the payload **as shipped**, and the trimmed shape is
carried as an arithmetic counterfactual, not as a measurement.

**Status of that trim — deployed.** It shipped in PR #1251 (`1b7b737d`),
merged `2026-12-18T18:04:25Z`, and reached production on
`2026-12-18T19:08:12Z`: deployment `8670880503` (sha `1b7b737d`, ref `main`,
env `production`) went `waiting` → `queued` `19:04:24Z` → `success`
`19:08:12Z`, and `GET /health` now returns
`version: 1b7b737d77369451ef1c85b6cd7da53cca206182`. The shipped rule is the
first half of the corrected split: `techDesignRef` becomes the first HTTP(S)
URL with trailing punctuation stripped, or `null` when the value holds no URL,
and `hasTechDesign` is unchanged — so the path-only row (`5279b310`) projects
`null`. **Run 3 below re-measures the same population on that build**: the
exception is gone from the payload, and this section stands as the dated
record of the pre-trim payload the trim removed.

### Sizes (production, Run 2 at `2026-12-18T13:29:40Z`) — the whole distribution, sorted by detail bytes

| measure | value |
|---|---|
| total detail bytes over the 61 tasks | 2,304,249 B |
| total projection bytes over the 61 tasks | 460,871 B |
| aggregate ratio | **5.0x** |
| tasks at or above the 10x bar | **5 of 61** |
| tasks below the 10x bar | **56 of 61** |
| smallest ratio (`dd239173`, a near-empty 7 kB task) | 7,163 B → 6,206 B (1.15x) |

The 12 busiest tasks, sorted by detail bytes — **the detail-bytes column is
Run 2's, at `2026-12-18T13:29:40Z`** (post-deploy on the pre-trim build
`74867519`) — with the `techDesignRef` split measured live at
`2026-12-18T18:29:33Z`:

| task | detail B | projection B | ratio | `techDesignRef` (url + prose) | prose share | ratio if the field were URL-only |
|---|---|---|---|---|---|---|
| `7f3ba2e1` | 551,323 | 6,115 | **90.2x** | 152 + 0 | 0% | 90.2x |
| `536e04fc` | 248,298 | 8,912 | **27.9x** | 174 + 0 | 0% | 27.9x |
| `5279b310` | 139,264 | 8,761 | **15.9x** | 71 (path, no URL) + 371 | 4% | 16.6x |
| `e1fb80f5` | 118,657 | 20,038 | **5.9x** | 148 + 8,191 | 41% | 10.0x |
| `feb028e2` (this task) | 110,462 | 9,857 | **11.2x** | 146 + 0 | 0% | 11.2x |
| `564fbe70` | 85,038 | 21,594 | **3.9x** | 154 + 5,308 | 25% | 5.2x |
| `55ac9240` | 80,020 | 4,237 | **18.9x** | 156 + 0 | 0% | 18.9x |
| `0d017d05` | 69,153 | 17,882 | **3.9x** | 159 + 7,290 | 41% | 6.5x |
| `4b6d901c` | 49,679 | 9,087 | **5.5x** | 129 + 2,486 | 27% | 7.5x |
| `a40542a6` | 44,998 | 25,190 | **1.8x** | 170 + 8,544 | 34% | 2.7x |
| `bd3fafe0` | 41,539 | 9,625 | **4.3x** | 176 + 5,104 | 53% | 9.2x |
| `2d0911f2` | 38,163 | 18,264 | **2.1x** | 132 + 6,719 | 37% | 3.3x |

Prose share is the comment-prose bytes divided by that task's projection bytes.
Shares in the table are rounded to the nearest whole percent; **band membership
is evaluated on the exact, unrounded byte shares**, so every band count below
is reproducible from the artefact rather than from the rounded cells.
The URL/prose split leaves a 2-byte separator between the URL and the comment
body, so the two parts sum to 2 B short of the field's measured length
(`0d017d05`: 159 + 7,290 + 2 = 7,451 B — what a direct read of
`techDesignRef` returns). `5279b310` holds no URL, so the shipped rule
projects `null` for it and drops the whole 444 B field, taking that task to
16.7x.

**AC2's bar is not met by production as shipped.** AC2 reads "for the busiest
tasks on the production board, the compact task response is at least 10x
smaller than the full task detail". **At Run 2's instant
(`2026-12-18T13:29:40Z`)** the 4th busiest task (`e1fb80f5`) is at
**5.9x** and is busier than `feb028e2` (11.2x), which does clear the bar — so
"the busiest tasks" cannot mean "the tasks that clear the bar". Over the whole
set, 5 of 61 tasks clear 10x and 56 do not; the aggregate is 5.0x.
**The ranking moves with the board.** The detail side of the ratio carries the
comment trail and the compact side does not, so a task's rank and ratio change
as comments land: the same 62-task population read live at
`2026-12-19T04:07:59Z` ranks `7f3ba2e1` first (579,313 B, 94.74x),
`feb028e2` second (286,678 B, 29.08x), `536e04fc` third (248,298 B, 27.86x),
`5279b310` fourth (139,264 B, 16.74x) and `e1fb80f5` fifth (118,657 B,
10.11x). Read the ranking and the table above as dated readings.

This is a **regression the structured facts introduced**, and Run 1's own
table shows it: `e1fb80f5` was 20.3x pre-deploy and is 5.9x now; `0d017d05`
was 21.7x and is 3.9x; `564fbe70` was 6.1x and is 3.9x. The tasks whose ratio
held are the ones whose fact payloads stayed small.

**Root cause — the same cause as the AC1 exception above, for part of the
set.** Among the twelve tasks tabulated above, the ratio tracks the
`techDesignRef` prose share closely: the five tasks at or above 10x carry
0–4% prose in that field, and **five of the seven** below the bar carry
25–53% on exact shares (`e1fb80f5` 40.88%, `0d017d05` 40.77%, `2d0911f2`
36.79%, `a40542a6` 33.92%, `4b6d901c` 27.36%); the other two fall just
outside the band — `564fbe70` at 24.58% and `bd3fafe0` at 53.03% — even
though the table's rounded cells read 25% and 53%. Across
the **whole set** the picture is different: of the 56 tasks below the bar,
**37 carry no `techDesignRef` prose at all** and 19 do. Those 37 are low for
a different reason — small detail payloads (4,346 B–34,705 B) against the
compact route's own floor (848 B–13,765 B), with ratios of **1.15x–6.54x,
median 1.47x**. Of the 19 that carry prose, **14 sit in the 25–53% band and
5 sit outside it** — `37f4d7d2` 2.27%, `89df92c8` 4.70%, `c78f62d6` 16.31%,
`564fbe70` 24.58% and `bd3fafe0` 53.03%. `564fbe70` and `bd3fafe0` are the
two edge cases the table rounds into the band; on the exact shares they sit
outside it, and a live re-read
(`564fbe70`: 21,594 B of projection and 5,308 B of prose; `bd3fafe0`: 9,625 B
and 5,104 B — both unchanged from the `18:29:33Z` measurement this section
cites) puts them outside on every reading. Individual shares drift as
payloads grow, the population does not.

The last column of the table is the counterfactual if `techDesignRef` were
trimmed to the URL — **arithmetic on the measured bytes of
`ac5_tdref_all_0340.py`, not a measurement** — and it is knife-edge on the
byte accounting: `e1fb80f5`'s trimmed ratio is 10.02x under that count (so it
crosses, and the count is 6 of 61) and 9.97x under a re-serialised-JSON byte
count (so it does not, and the count is 5 of 61). Either way the conclusion
holds: trimming moves the aggregate from 5.0x to 6.07x and lifts **at most
one** more task over the bar. The trim is necessary for AC1's letter but
**not sufficient** for AC2's 10x bar — 37 tasks are low for reasons the trim
does not touch. AC2's wording has to change to match what the shipped payload
does (for example, scoping it to tasks whose comment-derived fact payload
stays under N bytes), or the compact route has to shed more than the
tech-design prose.

### Script

The Run 2 script was `/Volumes/WD1/tmp/rowan/ac5_differential_v3_0227.py`
(scratch), output `/Volumes/WD1/tmp/rowan/ac5-differential-2026-12-19-0227.json`.
It imports the readers' own modules and calls the readers' own
`classify_task()` on both payloads; the summary block carries every number in
the tables above. Run 3 re-ran the same script against the trim build, and
**overwrote that local output file**. Both scripts now live in this
repository — `scripts/ac5-differential.py` (same code path, output path
overridable with `AC5_OUT`) and `scripts/ac5-tdref-prose-measurement.py` —
with the prose measurement's artefact under `docs/ops/evidence/`. The local
files are working scratch; the committed ones are the durable record.

---

## Run 3 — production, post-trim build (`1b7b737d`), three readers

### Anchor

- Production tasks-api `version` = `1b7b737d77369451ef1c85b6cd7da53cca206182`
  (`GET /health`) — the trim build, deployed **2026-12-18T19:08:12Z**
  (deployment `8670880503`, workflow run `50356353398`).
- The same three readers as Run 2, run from the canonical checkout at head
  `1b7b737d` — the readers' **own dispatch**, not an emulation of it.
- Population: the union of the queue reader's task set (55) and the
  pending-approval scanner's task set (62) = **62 tasks**, **0** fetch errors.
  The population grew from 61 to 62 because a task was created in between:
  the 62nd task is `37a00241` — it is in the scanner's candidate set but not
  in the AC5 61-task population — and it is **below** the bar at 1.93x
  (6,461 B detail / 3,347 B projection). The population growth therefore does
  **not** explain the change in the count over the bar.

### Result — the same verdict, on the trimmed payload

| gate | reader / comparison | before (detail) | after (projection) | mismatches |
|---|---|---|---|---|
| **R1** | queue classifier `classify_task()` over the queue set | `WAITING_EXTERNAL` 56 / `BLOCKED` 2 / `ACTIONABLE` 4 | `WAITING_EXTERNAL` 56 / `BLOCKED` 2 / `ACTIONABLE` 4 | **0** |
| **R2** | pending tech-design approval scanner | pending set `{0d017d05}` | pending set `{0d017d05}` | **1** entry — the `techDesignUrl` **string**; pending-set identity **0** |
| **R3** | slice-3 linked-PR set | 13 task ids | the same 13 task ids | **0** |
| **R4** | derived fact fields (`hasTechDesign`, `hasTechDesignWaiver`, `hasDeliveryMarker`, `deliveryUrls`, `reportsMissingDelivery`) | — | — | **0** |

Hydration: **62/62** from the projection route, **0** detail-route fallbacks,
`clientFactsPath` = structured 62 / legacy-projection 0 / detail-thread 0,
`distinctInputShapes` 62/62.

**R2's set is identical; its emitted string is not, and that is the trim.**
The scanner's legacy detail path still reads the first non-empty *tagged
value* (URL + comment prose) while the projection now carries the URL alone,
so the entry for `0d017d05` differs in the `techDesignUrl` **string** between
the two hydration paths. The **real** scanner — which hydrates from the
projection, exactly as it does in production — matches the projection side
(`realScannerCount: 1`, same id), so the scanner a client actually runs is
unaffected: what changed is that the value it prints no longer carries the
comment body.

### AC1 — the exception is closed

| measure | pre-trim (Run 2, `74867519`, **61 tasks**) | post-trim (Run 3, `1b7b737d`, **62 tasks**) |
|---|---|---|
| tasks whose `techDesignRef` carries comment prose | 20 of 61 | **0 of 62** |
| comment-prose bytes inside `techDesignRef` | 81,081 B | **0 B** |
| share of all projection bytes that is comment prose | 17.6% | **0.0%** |
| total projection bytes over the population | 460,871 B | **381,945 B** |

**The two columns are measured on different populations** — 61 tasks in Run 2
and 62 in Run 3 (`37a00241` joined the set) — and at different timestamps
(Run 2 at `2026-12-18T13:29:40Z`, Run 3 at `2026-12-18T19:34:39Z`), so the
byte totals are not a like-for-like subtraction. The prose **numerator** is
like-for-like: 0 B either way. The pre-trim share in that table is a
mixed-instant ratio by construction: the 81,081 B of prose is the
`techDesignRef` measurement's numerator (`2026-12-18T18:29:33Z`) and the
460,871 B denominator is Run 2's projection total (`2026-12-18T13:29:40Z`);
the committed artefact's own reconstruction, taken at one instant
(`2026-12-18T19:34:39Z`), reads 17.5%.

The prose is gone from the compact payload: the 62 projections are **81,189 B**
smaller than their pre-trim shape, every one of the **29** tasks that still
projects a reference projects a **URL only** (0 B of prose), and the **33**
tasks whose value holds no URL — `5279b310` among them — project `null`.

### AC2 — the bar still is not met, and the prose was never the whole cause

| measure | pre-trim (Run 2, **61 tasks**, `13:29:40Z`) | post-trim (Run 3, **62 tasks**, `19:34:39Z`) |
|---|---|---|
| total detail bytes over the population | 2,304,249 B | 2,396,365 B |
| total projection bytes | 460,871 B | 381,945 B |
| aggregate ratio | 5.0x | **6.27x** |
| tasks at or above the 10x bar | 5 of 61 | **6 of 62** |

**The baseline column is Run 2's own measurement**, quoted from the Run 2
section above (detail 2,304,249 B / projection 460,871 B over the 61-task
population at `2026-12-18T13:29:40Z`). It is not a separate reading: Run 2's
single read at `2026-12-18T13:29:40Z` produced the detail bytes, the
projection bytes and the totals in the Run 2 section alike; the only later
measurement in that section is the `techDesignRef` split, taken at
`2026-12-18T18:29:33Z`, which is a different quantity. QA's byte
adjudication fixes those totals to Run 2's read: anchoring the busiest-tasks
detail column at `13:29:40Z` closes the residual to 532 B on `feb028e2` and
11 B on `7f3ba2e1`, while anchoring it at `18:29:33Z` leaves 46,703 B and
23,656 B unexplained. The committed artefact corroborates the split: its
`preTrim` block reconstructs the pre-trim shape at `2026-12-18T19:34:39Z`
and reads 463,134 projection B / 5.17x — the later read, not Run 2's
460,871 B / 5.0x. An
earlier revision of this table carried a baseline (2,335,474 B /
466,748 B) that appears in **no** artefact and in **no** other section of
this document; it is 84,856 B larger than the entire post-trim 62-task
projection total (381,892 B), so it cannot be a subset of the Run 3
measurement either. That column has been restated on the numbers the
document's own evidence supports.

**Run 3 publishes one reading.** The reading in the table is the committed
one —
`docs/ops/evidence/ac5-tdref-prose-measurement-2026-12-18T193439Z.json`,
whose own `measuredAt` is `2026-12-18T19:34:39Z`; the file's name now
matches the instant it records: detail 2,396,365 B, projection 381,945 B,
aggregate 6.27x, 6 at or above 10x. An earlier reading on the same build,
twenty-five minutes before it, survives in local scratch only — detail
2,390,662 B, projection 381,892 B, aggregate 6.26x, 6 at or above 10x. Both
agree on every conclusion: 0 B of prose, 0 of 62 carrying prose, 6 of 62 at
or above the bar. Only the byte denominators moved, because the payloads
grew in the 25 minutes between the two readings. The committed artefact is
the durable record; the earlier reading is not a second Run 3 instant.

The trim moved the aggregate from 5.0x to 6.27x and lifted exactly **one**
more task over the bar — `e1fb80f5`, at **10.11x**, which sat at 5.95x before
the trim. That is the counterfactual Run 2 carried as arithmetic, now
measured. It is still **not sufficient**: 56 of 62 tasks stay below the bar,
and the **32** below-bar tasks that carry **no `techDesignRef` at all** are low
for a different reason — small detail payloads against the compact route's own
floor (ratios 1.15x–6.54x, median **1.28x**). The median is read from the
**32**-set's own rows, not from the note-pricing artefact's
`belowBarNoProseRatioMedian` — that field measures a different population,
the **31** below-bar tasks with no free-text prose at all. The 32-set's range
and median reproduce at every instant measured: `2026-12-18T19:09:08Z`,
`2026-12-18T19:34:39Z` and `2026-12-19T07:59:58Z` all read 1.15x–6.54x with a
median of **1.28x**.

The **1.48x** figure this paragraph used to carry is the **38**-task set's
median, not the 32-set's: **1.475** exactly, read at Run 3's instant
`2026-12-18T19:34:39Z` on the **post-trim** build, and it reproduces at every
instant from which it is derivable — the two committed readings,
`2026-12-18T19:34:39Z` and `2026-12-19T07:59:58Z`, both **1.475**, range
1.15x–6.54x. It is a different population from the 32-set, not a second
reading of the same one. AC2's wording has to change to match what the
shipped payload does, or the compact route has to shed more than the
tech-design prose.

**The payload carries a second free-text carrier: the approval notes.** The
budget above prices the `techDesignRef` carrier only. Every approval in the
compact payload also carries a free-text `note`, and the committed
measurement script does not price it. Measured by QA over the same 62-task
population (comment `183279a3`, pass 211; corrected in comment `5f6f7f0e`,
pass 212), the notes are **59,120 B across 30 of 62 tasks** — **15.48 %** of
the compact bytes — and replacing every non-null note with `null` in the raw
projection bytes gives **322,661 B**, aggregate **7.43x** by the document's own
Run 3 detail total (2,396,365 B / 322,661 B — the 7.45x quoted here previously
did not reconcile with it) and **7.79x** on the live read at
`2026-12-19T04:07:59Z` (2,514,916 B / 322,661 B), with **7 of 62** at
or above the bar (one added, none dropped: `bd3fafe0` moves 9.35x → 13.16x on
one 1,285 B note). Shedding the notes is therefore the second lever, not the
whole one, and an AC2 byte budget that prices the reference field alone
leaves **15.52 %** of the compact bytes unpriced — **59,284 B**, the note text
plus the JSON quoting and escaping around it. The **15.48 %** above names a
different quantity: the note **text** alone, 59,120 B, without the quoting.
Nulling a note removes both, which is why the two shares differ. The note
pricing is reproducible from the committed script
`scripts/ac5-note-pricing-measurement.py` and its artefact
`docs/ops/evidence/ac5-note-pricing-2026-12-19T040759Z.json` (measured
`2026-12-19T04:07:59Z`, server `1b7b737d`), which carries byte counts only —
no comment text. A second pair of artefacts re-measures the same population
with the same two scripts at `2026-12-19T07:59:58Z` (server `1b7b737d`, 62
tasks, 0 fetch errors, projection side byte-identical at 381,945 B):
`docs/ops/evidence/ac5-tdref-prose-measurement-2026-12-19T075958Z.json` and
`docs/ops/evidence/ac5-note-pricing-2026-12-19T075958Z.json`. The population
counts and the median corrected above are read from the second artefact's own
summary fields — `neitherCarrierCount` 28, `belowBarNoFreeTextProseCount` 31,
`belowBarNoFreeTextProseNotNeitherCarrier` (`1d2143a2`, `37f4d7d2`,
`95545741`) — not from QA's comment. `belowBarNoProseRatioMedian` (1.28) is
**not** quoted for the 32-set, because that field measures the **31**-set;
the 32-set's median is read from its own rows.

**"No prose at all" needs its population named: 28 or 31, and they are
different sets.** Both counts are read from the shipped script's own summary
fields at `2026-12-19T07:59:58Z` — `neitherCarrierCount` **28** and
`belowBarNoFreeTextProseCount` **31** — and they are not the same population:

- **28 of the 56** below-bar tasks carry **neither** carrier — no
  `techDesignRef` field and no approval note. The next slice is scoped by this
  set: they are low because of the compact route's own floor, which the trim
  does not touch.
- **31 of the 56** below-bar tasks carry **no free-text prose at all** — the
  same 28 plus three tasks that keep a **URL-only** reference and no note
  (`1d2143a2`, `37f4d7d2`, `95545741`), which project a reference but no prose.

The earlier sentence quoted **38** and **ten**. Both were pre-trim readings,
and both reconcile against the committed artefact's own `preTrim` block. The
**38** is the below-bar population that carries no prose in the **pre-trim**
shape: the **32** below-bar tasks with no reference at all plus the **6**
below-bar tasks that keep a URL-only reference and no prose, 32 + 6 = **38**.
The **ten** is that block's payload-wide `tasksUrlOnly` count. The artefact's
shipped-shape `tasksNoRef` **33** measures a different shape — the reference
field as it ships now — so it is not the number the 38 was drawn from.

With the shipped script at `2026-12-19T07:59:58Z` the below-bar set carrying
**no `techDesignRef` at all** is **32**, of which **4** carry approval-note
prose (`0a3661f1`, `1b46d99a`, `eead5089`, `437930ac`) — 32 − 4 = the same 28.
Payload-wide, the no-free-text-prose count is **32** — the 28, plus the three
URL-only reference carriers, plus the one over-bar task that carries no note.

The other 25 below-bar tasks carry 48,649 B of note prose and **five of the
six** over-bar tasks carry a further 10,471 B (48,649 + 10,471 = the 59,120 B
total) — the sixth over-bar task, `e1fb80f5`, carries no note at all.

### Script, artefacts and provenance

**The committed artefact.** `scripts/ac5-tdref-prose-measurement.py` (in this
repository) with its artefact
`docs/ops/evidence/ac5-tdref-prose-measurement-2026-12-18T193439Z.json` —
measured `2026-12-18T19:34:39Z` against server `1b7b737d`, population 62,
0 fetch errors. The script measures **both** shapes in one run: the field as
the projection ships it now, and the field as the projection shipped it
before the trim (reconstructed from the detail payload with the reader's own
legacy rule), so the pre-trim figures stay re-derivable after the trim
deployed. Its `preTrim` block carries the pre-trim shape at that timestamp:
**20 of 62** tasks carrying prose (19 URL + prose, 1 path + prose), 10 URL
only, 32 with no reference at all, **81,081 B** of prose, 5 at or above 10x
— and **6** under the shipped rule.

**The pending-approval scanner, run live.** A separate live invocation of
`pending_tech_design_approvals.py --json` returned one pending approval,
task `0d017d05`, carrying the URL-only value
`https://github.com/Stoffer-Industries/sindustries/blob/task-0d017d05-capacity-gate-doing-count/docs/specs/feature-task-capacity-gate-doing-count-tech-design.md`
— so the reader still prints the design URL without receiving the prose that
follows it on the detail route. Artefact:
`/Volumes/WD1/tmp/rowan/projection-trim/pending-after.json`.

**Two local artefacts were overwritten by Run 3, and only one overwrite was
disclosed before.** Both local files cited by earlier revisions of this
document were re-used for Run 3:

- `/Volumes/WD1/tmp/rowan/ac5-differential-2026-12-19-0227.json` — Run 3
  overwrote the fixed-name local artifact; its embedded `measuredAt` and
  checkout SHA identify this run.
- `/Volumes/WD1/tmp/rowan/ac5-tdref-all-2026-12-19-0340.json` — **also**
  overwritten by Run 3. It now carries `measuredAt 2026-12-18T19:09:08Z` and
  the Run 3 summary (62 tasks, 0 B of prose, 381,892 projection B, 6.26x, 6
  at or above 10x). It no longer holds the Run 2 measurement.

**Consequence, stated plainly.** The Run 2 section is **not** re-derivable
from the local artefacts this document cites: running the Run 2 command today
against production produces Run 3's numbers, because production has moved.
Run 2 is a historical measurement. Its prose figures survive
re-derivation through the committed artefact's `preTrim` block above
(81,081 B; 20 of 62 carrying prose), but the byte **denominators** quoted in
the Run 2 section were read at `2026-12-18T13:29:40Z` and are not
recoverable from any current artefact. The committed artefact is the durable
record; the local files are working scratch.

---

## Run 1 — method (pre-deploy, queue reader only)

- **Reader:** the live copy that actually runs,
  `~/.openclaw/workspace/codebases/sindustries/agents/skills/ops/tasks-api/scripts/agent_task_queue.py`
  (not a worktree — the readers execute from the workspace checkout).
- **Hydration A (baseline):** `GET /tasks/:id` — the detail route, which ships the
  whole comment thread.
- **Hydration B (candidate):** `GET /tasks/:id/workflow-projection` — the compact
  route, which ships the derived facts instead of the thread.
- **Classifier:** the same `classify_task()` the queue uses, applied to both
  payloads, with the same arguments.
- **Task set:** the union of the live Rowan and Ivy queue task sets
  (54 tasks, all assigned to Rowan). The Rowan queue already carries
  the tasks the other lanes own, so this is the live production task set the
  readers see; the Ivy lane was run separately as a second check (see below).
- **Inputs are provably different:** for
  54/54 tasks the detail payload carries `comments` and the
  projection payload does not. Identical verdicts therefore cannot be an
  artefact of both sides fetching the same document.

## Run 1 — result (queue reader only)

| measure | value |
|---|---|
| tasks compared | 54 |
| fetch errors | 0 |
| **verdict mismatches** | **0** |
| distinct input shapes (detail has `comments`, projection does not) | 54/54 |
| total detail bytes over the set | 2,064,915 B |
| total projection bytes over the set | 220,459 B |
| aggregate size ratio | 9.4x |
| per-task size ratio min / median / max | 1.6x / 5.7x / 59.5x |

Verdict mix (identical on both sides): `ACTIONABLE` ×3, `BLOCKED` ×2, `WAITING_EXTERNAL` ×49.

### Two levels, both clean

1. **Envelope level** — the whole reader was run twice per lane, once with
   `TASKS_QUEUE_PROJECTION=1` and once without, and the two emitted JSON
   envelopes were compared byte for byte. For both Rowan and Ivy the detail
   envelope and the projection envelope are **byte-identical**, including
   `actionableTaskCount`, every task's `classification` and `reason`, the
   `reviewRequests` set, `topCandidate`, the merge/approval sets and
   `taskProjectionOmissionCount` (0 in every run).
2. **Task level** — the table below compares the classifier's verdict on each
   task's two payloads.

### Per-task verdicts (detail vs projection)

| task | status | detail B | compact B | ratio | verdict | same |
|---|---|---|---|---|---|---|
| `3ce7d26e` | doing | 21,678 | 8,872 | 2.4x | `ACTIONABLE` | yes |
| `feb028e2` | doing | 17,991 | 4,762 | 3.8x | `ACTIONABLE` | yes |
| `7ef87027` | open | 11,547 | 2,008 | 5.8x | `ACTIONABLE` | yes |
| `19241c82` | open | 33,758 | 4,818 | 7.0x | `BLOCKED` | yes |
| `37f4d7d2` | open | 12,876 | 1,983 | 6.5x | `BLOCKED` | yes |
| `5279b310` | acceptance | 141,837 | 6,671 | 21.3x | `WAITING_EXTERNAL` | yes |
| `536e04fc` | acceptance | 252,195 | 4,236 | 59.5x | `WAITING_EXTERNAL` | yes |
| `55ac9240` | acceptance | 82,476 | 8,279 | 10.0x | `WAITING_EXTERNAL` | yes |
| `564fbe70` | acceptance | 86,078 | 14,109 | 6.1x | `WAITING_EXTERNAL` | yes |
| `a610bbf9` | acceptance | 35,156 | 12,819 | 2.7x | `WAITING_EXTERNAL` | yes |
| `7f3ba2e1` | doing | 435,648 | 7,906 | 55.1x | `WAITING_EXTERNAL` | yes |
| `08907c9e` | open | 5,384 | 2,897 | 1.9x | `WAITING_EXTERNAL` | yes |
| `324505ba` | open | 4,619 | 2,846 | 1.6x | `WAITING_EXTERNAL` | yes |
| `4f1e0e17` | open | 7,317 | 2,856 | 2.6x | `WAITING_EXTERNAL` | yes |
| `5ef19934` | open | 5,426 | 2,826 | 1.9x | `WAITING_EXTERNAL` | yes |
| `63ce6601` | open | 10,462 | 2,307 | 4.5x | `WAITING_EXTERNAL` | yes |
| `69acef08` | open | 6,219 | 2,842 | 2.2x | `WAITING_EXTERNAL` | yes |
| `7905b5af` | open | 5,901 | 2,840 | 2.1x | `WAITING_EXTERNAL` | yes |
| `88c124b8` | open | 6,541 | 2,856 | 2.3x | `WAITING_EXTERNAL` | yes |
| `a43347c4` | open | 4,618 | 2,834 | 1.6x | `WAITING_EXTERNAL` | yes |
| `a6145d38` | open | 4,591 | 2,821 | 1.6x | `WAITING_EXTERNAL` | yes |
| `c78f62d6` | open | 13,590 | 1,617 | 8.4x | `WAITING_EXTERNAL` | yes |
| `c91f2e52` | open | 5,105 | 2,831 | 1.8x | `WAITING_EXTERNAL` | yes |
| `db3234a6` | open | 6,647 | 2,850 | 2.3x | `WAITING_EXTERNAL` | yes |
| `dc1dcc83` | open | 4,568 | 2,832 | 1.6x | `WAITING_EXTERNAL` | yes |
| `dd239173` | open | 7,400 | 2,864 | 2.6x | `WAITING_EXTERNAL` | yes |
| `e4ba1e59` | open | 5,988 | 2,839 | 2.1x | `WAITING_EXTERNAL` | yes |
| `e547c3ed` | open | 4,671 | 2,876 | 1.6x | `WAITING_EXTERNAL` | yes |
| `ec088187` | open | 6,076 | 2,865 | 2.1x | `WAITING_EXTERNAL` | yes |
| `f44ef32e` | open | 5,422 | 2,829 | 1.9x | `WAITING_EXTERNAL` | yes |
| `0a3661f1` | ready | 21,729 | 3,032 | 7.2x | `WAITING_EXTERNAL` | yes |
| `0d017d05` | ready | 70,140 | 3,232 | 21.7x | `WAITING_EXTERNAL` | yes |
| `104a9c20` | ready | 26,451 | 2,400 | 11.0x | `WAITING_EXTERNAL` | yes |
| `14103839` | ready | 26,957 | 3,175 | 8.5x | `WAITING_EXTERNAL` | yes |
| `1b46d99a` | ready | 18,589 | 3,237 | 5.7x | `WAITING_EXTERNAL` | yes |
| `1d2143a2` | ready | 35,793 | 2,322 | 15.4x | `WAITING_EXTERNAL` | yes |
| `1d343dca` | ready | 33,290 | 3,450 | 9.6x | `WAITING_EXTERNAL` | yes |
| `2d0911f2` | ready | 38,794 | 4,039 | 9.6x | `WAITING_EXTERNAL` | yes |
| `307cb2d3` | ready | 31,020 | 3,162 | 9.8x | `WAITING_EXTERNAL` | yes |
| `37b8b885` | ready | 30,421 | 2,518 | 12.1x | `WAITING_EXTERNAL` | yes |
| `437930ac` | ready | 15,481 | 3,785 | 4.1x | `WAITING_EXTERNAL` | yes |
| `4b6d901c` | ready | 50,378 | 2,568 | 19.6x | `WAITING_EXTERNAL` | yes |
| `4c944152` | ready | 32,087 | 3,687 | 8.7x | `WAITING_EXTERNAL` | yes |
| `5a4aa3a2` | ready | 18,582 | 2,301 | 8.1x | `WAITING_EXTERNAL` | yes |
| `89df92c8` | ready | 28,949 | 2,683 | 10.8x | `WAITING_EXTERNAL` | yes |
| `95545741` | ready | 28,114 | 4,137 | 6.8x | `WAITING_EXTERNAL` | yes |
| `9813eead` | ready | 7,411 | 2,467 | 3.0x | `WAITING_EXTERNAL` | yes |
| `9fe43d8f` | ready | 30,188 | 3,587 | 8.4x | `WAITING_EXTERNAL` | yes |
| `a40542a6` | ready | 45,637 | 11,021 | 4.1x | `WAITING_EXTERNAL` | yes |
| `afb7e861` | ready | 36,733 | 2,900 | 12.7x | `WAITING_EXTERNAL` | yes |
| `bd3fafe0` | ready | 42,154 | 10,434 | 4.0x | `WAITING_EXTERNAL` | yes |
| `da2ac454` | ready | 7,127 | 2,448 | 2.9x | `WAITING_EXTERNAL` | yes |
| `e1fb80f5` | ready | 120,446 | 5,926 | 20.3x | `WAITING_EXTERNAL` | yes |
| `eead5089` | ready | 16,659 | 3,157 | 5.3x | `WAITING_EXTERNAL` | yes |

## Run 4 — behavioural measurement (AC3, AC4, and the AC6 board half)

**When:** `2026-12-18T23:30:20Z` · **Build:** post-trim `1b7b737d` (unchanged
since Run 3) · **Route:** `GET /tasks/:id/workflow-projection` on
`https://tasks-api.sindustries.co.nz/api/v1` · **Credential:** Rowan's agent token ·
**Population:** two live Rowan tasks — `feb028e2` (the task under measurement) and
`3ce7d26e` as the control.

AC5 is a differential claim about *verdicts*; AC3 and AC4 are behavioural claims
about the *read path*, so they are measured by issuing reads and one write and
watching the validators move. Nothing is simulated: every number below is a live
HTTP response, and the raw responses ship with this document as
`docs/ops/evidence/ac3-ac4-behaviour-2026-12-18T2330Z.json`.

### AC3 — an unchanged task's repeat read transfers no body

| read | request | status | bytes | validator |
|---|---|---|---|---|
| fresh | `GET /tasks/feb028e2…/workflow-projection` | `200` | 9,857 | `W/"tasks-projection-v1-29-f10f9947294dd3d4-78c3d40614e7ab92"` |
| repeat | same + `If-None-Match: <validator>` | **`304`** | **0** | unchanged |

The validator is matched **before** the projection query runs, so the `304` costs no
projection read at all: the body is not merely truncated, it is never built.

### AC4 — a write to one task does not invalidate another task's cached read

| step | request | status | bytes | validator |
|---|---|---|---|---|
| control, fresh | `GET /tasks/3ce7d26e…/workflow-projection` | `200` | 10,405 | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |
| control, re-read before any write | same | `200` | 10,405 | unchanged — the control is stable, so a later `304` cannot be an unrelated bump in disguise |
| **the write** | `POST /tasks/feb028e2…/comments` (one comment, `72091815-…`) | `201` | 478 | — |
| control, cached read after the write | same + `If-None-Match: <control validator>` | **`304`** | **0** | unchanged |
| control, fresh after the write | same | `200` | 10,405 | **unchanged** — the write left the control's revision at `1` |

### AC3, second clause — a changed task's read returns the fresh content

`feb028e2`'s revision moved **29 → 30** on that write, so its cached read answered
`200` with the current projection instead of the stale body.

The payload **fields** did not move: 9,857 B before and after, byte-identical. That
is by design, not a miss. The projection exposes only marker-bearing comment facts —
`latestProgressComment`, `latestDeliveryComment`, `hasDeliveryMarker`,
`hasTechDesign` — so a comment that carries no marker is invisible to it, which is
the same property AC1 rests on. The validator's **revision** component is a
durable per-task counter: it moves when the task's write-visible state moves, and
the read then returns the current projection. The validator's *last* component is
**not** a content hash — it is the hash of the **caller's authorization scope**
(`projectionScopeKey()` in `services/tasks-api/src/routes/tasks/_etag.ts`), so it
is constant across tasks **only for one caller**. Run 5's eight-task table
measured one credential; the three-credential control below measures three.

The write used for the scoped-invalidation test is a comment on the task under
measurement — the only write available that is both real and semantically honest.
The write that would move a payload *field* is a marker-bearing comment, and
posting a false `[implementer-prs]` or `[feature-task-progress-checklist]` marker
would have corrupted the very verdict the queue reads. **Run 5 below uses the
marker-bearing write the ordinary delivery flow had already made**, so the payload
is measured moving at byte level without any marker being invented.

### AC6 (board half) — first datapoint, and the claim is still open

| read | status | bytes | validator | repeat |
|---|---|---|---|---|
| `GET /tasks?limit=100` | `200` | 54,556 | `W/"tasks-summary-v2-1356-…"` | **`304`**, 0 B |
| `GET /tasks?limit=100&assignee=Rowan` | `200` | 54,734 | `W/"tasks-summary-v2-1356-…"` | **`304`**, 0 B |
| `GET /tasks?limit=100&status=active` | **`400`** | 76 | `W/"4c-KC1PbdpdFvG5EFHgkAOZ4X0h91I"` | **`400`**, 76 B |

The third read is recorded because it happened: `status=active` is not a filter the
list route accepts, and it answers `400` on every attempt. It is in the shipped
artefact, so it is in the table.

The board's list route answers with a list validator and a `304` on a matching one.
Today's list response size is now on record as the baseline a pre/post comparison
needs. **This does not close AC6's board half**: "unchanged" needs a *pre-change*
list size, and the 20 %-of-108.8 MB egress bound needs a **closed** window — the
same clock constraint AC6/AC7's egress half is under. The raw reads ship as
`docs/ops/evidence/ac6-board-list-2026-12-18T2330Z.json`.

## Run 5 — the marker write, the validator's components, and the board list across the window

**When:** `2026-12-19T00:32:24Z`, with the byte-level re-measurement at
`2026-12-19T00:03:00Z` · **Build:** post-trim `1b7b737d` (unchanged since Runs 3
and 4) · **Routes:** `GET /tasks/:id/workflow-projection` and `GET /tasks`, both on
`https://tasks-api.sindustries.co.nz/api/v1` · **Credential:** Rowan's agent token
· **Population:** `feb028e2` (the task under measurement) plus seven other live
tasks · **Writes:** none. The run is read-only.

Run 4 left AC3's second clause **exercised but not byte-distinguishable**: the
write it used carried no marker, so the payload could not move and the clause was
not proven at byte level. This run closes that clause with the write the ordinary
delivery flow had already made, settles what the validator's components are, and
takes a second AC6 board datapoint. The raw responses ship as
`docs/ops/evidence/ac3-clause2-marker-write-2026-12-19T0032Z.json`.

> **Superseded in part.** In that artefact the measurements stand, but two
> interpretations do not: the verdict
> `the_validators_last_component_is_not_a_digest_of_the_body` (whose conclusion
> called the last component "a shared constant across tasks and revisions", and
> whose field names carried that `shared_` prefix) and the
> `unreproducedObservation` block. Both are **superseded by
> `docs/ops/evidence/ac3-validator-scope-key-control-2026-12-19T0230Z.json`**,
> which measures one task under three credentials and shows the last component
> is the caller's authorization-scope digest. Both artefacts are edited in place
> to carry that supersession; no measured value was changed.

**How to read the digests.** Every `sha256` in the Run 5 artefact is the
**SHA-256 of the raw response body**, recorded in full (64 hex characters), so a
reader with a saved body can re-derive it:

```bash
shasum -a 256 saved-body.json        # or: openssl dgst -sha256 saved-body.json
```

The Run 4 artefact's `sha256` field is the same digest truncated to its first 16
hex characters. The digest is **not** the validator's last component — see below.

### AC3, second clause — a marker-bearing write changes the bytes, and a stale validator gets the fresh body

| read | revision | status | bytes | body sha256 (first 16) | validator |
|---|---|---|---|---|---|
| `2026-12-18T23:30:20Z`, before the marker | 29 | `200` | 9,857 | `83f1cb2709c1ac8b` | `W/"tasks-projection-v1-29-f10f9947294dd3d4-78c3d40614e7ab92"` |
| the same read, `If-None-Match: <that validator>` | 29 | **`304`** | **0** | — | unchanged |
| `2026-12-19T00:03:00Z`, after the marker | 32 | `200` | 9,857 | **`f4c0208ea9032709`** | `W/"tasks-projection-v1-32-f10f9947294dd3d4-78c3d40614e7ab92"` |
| **the same read, `If-None-Match: <the 23:30:20Z validator>`** | 32 | **`200`** | **9,857** | **`f4c0208ea9032709`** | unchanged — **not** a `304` |
| `2026-12-19T00:32:24Z`, live | 34 | `200` | 9,857 | `f4c0208ea9032709` | `W/"tasks-projection-v1-34-f10f9947294dd3d4-78c3d40614e7ab92"` |

The write that moved it was **the delivery marker the ordinary flow had already
made**: the `[implementer-prs]` comment `4721f2b7-…` at `2026-12-18T23:34:41Z`,
carrying PR #1256's URL. It is a marker-bearing write by design. **No marker was
fabricated, and none was needed** — the honest probe was already in the delivery
path.

**The revision ladder — one write, one step.** The revision is a durable
per-task counter (`TaskProjectionRevision`), so it advances once per write. Over
the measured window the writes on `feb028e2` were:

| write | at | marker? | revision after |
|---|---|---|---|
| `72091815` — the Run 4 probe | `2026-12-18T23:30:21.210Z` | no | 29 → **30** |
| `021d4b8d` — the AC3/AC4 measurement note | `2026-12-18T23:33:02.173Z` | no | 30 → **31** |
| `4721f2b7` — the delivery marker | `2026-12-18T23:34:41.568Z` | **yes** | 31 → **32** |
| `c99b7943` — the non-marker control | `2026-12-19T00:03:41.433Z` | no | 32 → **33** |
| `3ea1c35c` — the timestamp correction | `2026-12-19T00:04:46.368Z` | no | 33 → **34** |

So the marker write moved the revision **31 → 32** — one step, like every other
write. The **29 → 32** span in the table above is the *window* between the two
reads that bracket the marker, and it covers **three writes**, not one. Every
step is derivable from the artefacts already shipped: the Run 4 artefact's `A3`/`A4`
reads are at revision 30 with the payload digest still `83f1cb2709c1ac8b`, and
the `2026-12-19T00:03:00Z` read answers revision 32 with the marker as the last
write before it.

**Why `021d4b8d` is not a marker-bearing write, even though its prose quotes
`[implementer-prs]`.** The marker class is a **prefix** match on the trimmed
comment body: `loadWorkflowFacts` selects the delivery comment with
`starts_with(btrim(body), '[implementer-prs]' | '[rowan-prs]')`
(`services/tasks-api/src/routes/tasks/_workflowProjection.ts`). `021d4b8d`
mentions the token inside a sentence — it does not start with it — so it is an
ordinary comment: it moves the revision and leaves the payload alone. A marker
quoted in prose is not a marker.

**Why the payload's byte length never moves.** The projection comment carries
facts, not prose — `projectionComment()` emits no `text` key — so swapping the
delivery comment changes the payload's bytes while its length stays constant at
9,857 B. Length equality says nothing here; only the digest separates two
bodies.

- **Same length, different bytes.** 9,857 B before and after; the SHA-256 of the
  body moved `83f1cb27…` → `f4c0208e…`. **Length equality says nothing here** —
  the projection comment carries facts, not prose, so swapping the delivery
  comment changes the bytes and not the length; only the digest tells the two
  bodies apart.
- **A stale validator gets the fresh body.** A client still holding the
  `2026-12-18T23:30:20Z` validator received `200` with 9,857 B of fresh content —
  not `304`, and not the stale body. That is AC3's second clause, at byte level.
- **The non-marker control moves the revision and leaves the payload alone.** A
  comment carrying no marker moved the revision 32 → 33 and the payload digest
  did not move (`f4c0208e…` on both sides). That write is `c99b7943` at
  `2026-12-19T00:03:41Z`; the next write, `3ea1c35c`, took the revision to 34
  with the digest still `f4c0208e…`. The payload changes **only** when a
  marker-bearing fact changes; the revision moves on **any** write.
- **AC4 held across the window.** The control `3ce7d26e` carried the same
  validator before the marker write and after it (revision `1`, same components),
  and its cached read still answers `304` with 0 B.

### The validator's last component is the caller's scope hash, not a digest of the body

Eight live tasks, eight different bodies, one identical last component:

| task | revision | bytes | body sha256 (first 16) | validator |
|---|---|---|---|---|
| `feb028e2…` | 34 | 9,857 | `f4c0208ea9032709` | `W/"tasks-projection-v1-34-f10f9947294dd3d4-78c3d40614e7ab92"` |
| `3ce7d26e…` | 1 | 10,405 | `f056f8deaef15267` | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |
| `e1fb80f5…` | 1 | 11,737 | `a537adb014a11327` | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |
| `a40542a6…` | 1 | 16,507 | `2b6a5d6166e6e685` | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |
| `bd3fafe0…` | 1 | 4,443 | `b4f26f2dd0a2b392` | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |
| `a610bbf9…` | 1 | 13,765 | `89e5de319e3099b4` | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |
| `7ef87027…` | 1 | 5,678 | `11a4b903b48881ce` | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |
| `1d343dca…` | 1 | 8,171 | `7ae019c740895126` | `W/"tasks-projection-v1-1-f10f9947294dd3d4-78c3d40614e7ab92"` |

- The last component is **identical across all eight** — so it is **not
  task-specific**, and it cannot be a digest of any one task's body.
- It is also **unchanged when the body changed**: `feb028e2`'s body moved at
  revision 32 (`83f1cb27…` → `f4c0208e…`) while the last component stayed
  `78c3d40614e7ab92`, exactly as it was at revision 29.
- **Both of those hold because all eight reads used one credential.** The last
  component is `sha256(scopeKey)[:16]` over the caller's scope key, so one
  caller gets one value across every task — and a second caller gets a
  different one. See the three-credential control below.
- The second component, `f10f9947294dd3d4`, is the **same value on the list
  route** (`tasks-summary-v2-1360-f10f9947294dd3d4-…`) because it is the
  **required-approvals policy fingerprint** on both routes
  (`loadRequiredApprovalsConfig().hash` →
  `canonicalConfigFingerprint(version, source, mappings, owners)`), **not** a
  build id: a policy change moves it and a rebuild does not.

**So the projection validator reads as
`tasks-projection-v1-<revision>-<policy-hash>-<caller-scope-hash>`, and the
revision is the only per-task, per-write content signal.** The last component is
not a content hash, and it is not "a projection digest" either: a digest of the
projection would differ between these eight bodies, and would have moved when
`feb028e2`'s body moved. A reader who re-derives the last component from the
body with SHA-256 will mismatch — correctly — and should read the **revision** as
the content signal. A reader who re-derives it from **their own** scope key will
match — also correctly — because that is what it is.

### The observation that did not reproduce now reproduces — it was a different credential

A live read recorded in the review thread of PR #1256 at `2026-12-18T23:53:24Z`
reported the projection validator's last component as `ef926406831221e6` at
revision 32, while the reads in this document return `78c3d40614e7ab92`. **That
gap reproduces, and it is not a content difference.** It is a **caller**
difference: the last component is the hash of the caller's authorization scope,
so two credentials reading the same task at the same revision get two different
validators over a byte-identical body.

The control below is one row, three credentials, one task, one revision, one
policy component — and three different last components over the same body bytes.

| credential | scope key | last component | status | bytes | body sha256 (first 16) |
|---|---|---|---|---|---|
| Rowan's agent token | `service\|Rowan\|` | `78c3d40614e7ab92` | `200` | 10,405 | `f056f8deaef15267` |
| the shared service token | `service\|Quinn\|tech_design` | `ef926406831221e6` | `200` | 10,405 | `f056f8deaef15267` |
| QA's agent token (QA pass 217) | `service\|Ash\|qa_agent` | `635574c6750412ed` | `200` | 10,405 | `f056f8deaef15267` |

Task `3ce7d26e-61cc-450b-ba07-9ddec8c64f47`, revision `1`, second component
`f10f9947294dd3d4` on all three reads. The body is **byte-identical** across the
three; only the last component moves. `ef926406831221e6` is therefore **not** an
unreproduced observation — it is the shared service token's scope hash, and it
reproduces exactly.

Each value is derivable from the shipped source with no request at all. The
route calls `buildProjectionEtag(revisionRow.revision,
loadRequiredApprovalsConfig().hash, projectionScopeKey(req.user))`, and
`projectionScopeKey()` returns `service|<actor>|<approvalTypes>` for a service
principal, so the last component is `sha256(scopeKey)[:16]`:

```console
$ printf '%s' 'service|Rowan|' | shasum -a 256 | cut -c1-16
78c3d40614e7ab92
$ printf '%s' 'service|Quinn|tech_design' | shasum -a 256 | cut -c1-16
ef926406831221e6
$ printf '%s' 'service|Ash|qa_agent' | shasum -a 256 | cut -c1-16
635574c6750412ed
```

So the "shared constant" this document previously published was a
**caller-scoped** value that happened to be shared across eight reads made with
one credential. The evidence is in
`docs/ops/evidence/ac3-validator-scope-key-control-2026-12-19T0230Z.json`.

### The board list — second datapoint, and the claim is still open

| read | `2026-12-18T23:30:33Z` | `2026-12-19T00:32:24Z` | verdict |
|---|---|---|---|
| `GET /tasks?limit=100` | `200`, 54,556 B, sha `620fa90ea085183f` | `200`, **54,556 B**, sha **`620fa90ea085183f`** | **byte-identical body** |
| `GET /tasks?limit=100&assignee=Rowan` | `200`, 54,734 B, sha `f9078967a95ca7d3` | `200`, **54,734 B**, sha **`f9078967a95ca7d3`** | **byte-identical body** |

- The board's list response is **byte-identical across the window**, and the
  list validator's last component is unchanged for both queries (`2bfe2fc0ba104119`
  and `b92b67770dc7ffe5`).
- The **count-like component moved** `1356` → `1360` across the same window
  while the body stayed byte-identical, so it is **not** a count of the rows
  returned. It is not asserted to be anything.
- On the list route the last component **does** vary with the query — `limit=1`
  answers `5f9f752df23070a5` where `limit=100` answers `2bfe2fc0ba104119` at the
  same instant — and it is **not** the SHA-256 of the response body either
  (`limit=1`: body sha `4b8bb04e9e5309a8…`).

**This still does not close AC6's board half.** "Unchanged" is now measured
across a 29-minute post-change window, but AC6 asks for the board's list
response and request pattern to be **unchanged by this change** — which needs a
*pre-change* list size — and the 20 %-of-108.8 MB egress bound needs a **closed**
window, the same clock constraint AC6/AC7's egress half is under.

## What this does and does not close

**Run 3 (post-trim build, three readers) — what it closes:**

- **AC5 is measured on the live path.** All three readers named by the tech
  design — the queue classifier, the pending-approval scanner, and the
  slice-3 fact reader — produce identical verdicts on the production task
  set, with the client hydrating 62/62 tasks from the compact route and
  taking the structured-facts path on 62/62. Nothing fell back to the detail
  route, so the comparison is the one the client actually experiences. Run 2
  established this on the pre-trim build; Run 3 re-established it on the
  trim build, with the same verdict mix.
- **AC1's "no comment text" clause is measured, and it holds as shipped.**
  The projection ships no comment-thread key, the two `latest*Comment` fields
  are fact objects with no `text` key at all, and `techDesignRef` — the third
  comment-derived field — now carries a **URL only**: **0 B** of comment prose
  across the 62-task population, measured on the trim build `1b7b737d`.
  Before that trim it carried the tech-design comment body on **20 of 61**
  tasks (81,081 B, 17.6% of all projection bytes); the exception was named,
  bounded and measured, and the server-side trim that closes it shipped in PR
  #1251 (`1b7b737d`) and reached production on `2026-12-18T19:08:12Z`.
- **AC2's size bar does not hold as shipped, and the distribution is
  published rather than summarised.** On the trim build, 6 of 62 tasks clear
  10x and 56 do not; the aggregate is **6.27x at Run 3's instant
  (`2026-12-18T19:34:39Z`)**. The trim moved the aggregate
  from 5.0x to 6.27x and lifted exactly **one** task over the bar
  (`e1fb80f5`, 5.95x → 10.11x) — the counterfactual Run 2 carried as
  arithmetic, now measured. It is still not sufficient: **32 of the 56
  below-bar tasks carry no `techDesignRef` at all**, and they are low because the
  compact route's own floor dominates on small detail payloads — and the count
  depends on the population named: with the approval notes counted as prose
  too, **28** of the 56 below-bar tasks carry **neither** carrier, while **31**
  carry **no free-text prose at all** (the 28 plus three URL-only reference
  carriers — `1d2143a2`, `37f4d7d2`, `95545741`; see the AC2 section above).
  AC2's wording has to change to match what the
  shipped payload does, or the compact route has to shed more than the
  tech-design prose.

**Still outstanding — not closed by this document:**

- **AC6 (egress half) and AC7 (production Neon egress).** The measurement
  window must start at the change, not at the plan, and it must sit on the
  hourly grid the Neon hourly series is measured on. Two corrections to the
  window this document published earlier, both re-derived against production
  on `2026-12-18T21:30Z`:

  - **The anchor named the wrong deploy.** `2026-12-18T13:09:16Z` is the
    completion of production deployment `8663581099`, which is the
    **pre-trim** build `74867519` — the Run 2 baseline build. The change
    under measurement is the trim (PR #1251, build `1b7b737d`), whose
    production deployment `8670880503` succeeded at `2026-12-18T19:08:12Z`.
    The window is anchored on the trim's deploy, not on the baseline build's
    deploy.
  - **The boundaries were off the hour grid.** The hourly series is measured
    on whole hours, so a `13:09:16Z` boundary can never be satisfied: the
    shipped script refuses the read *before* it reads anything, with the
    cause "not on the hour grid the hourly series is measured on, so no read
    can satisfy it ... Floor the instant to the hour and read again"
    (exit 1). Reproduced on the closed `2026-12-16` window; the floored
    twin of the same 24 hours exits 0 with 24 buckets, exact boundaries and
    no dropped tail (1,007,092,796 B public).

  The rule is unchanged in substance — the window is the **next** 24 hours
  after the deploy completion, i.e. the *second* day, so it samples
  steady-state traffic and deliberately excludes the first 24 h post-deploy,
  and it is not "the window after the change" — but it is now anchored on the
  trim's deploy (`19:08:12Z`) and floored to the hour:

  ```bash
  cd ~/.openclaw/workspace/codebases/sindustries
  node scripts/read-neon-egress-window.mjs \
    --from 2026-12-19T19:00:00Z --to 2026-12-20T19:00:00Z --expect-buckets 24 --json
  ```

  It closes at `2026-12-20T19:00:00Z`. The first bucket (19:00–20:00Z on the
  19th) carries 8 m 12 s of pre-trim traffic — the trim landed at 19:08:12Z —
  which is 0.57 % of the window; the strict zero-contamination variant starts
  at the next whole hour (`2026-12-19T20:00:00Z` → `2026-12-20T20:00:00Z`)
  and closes an hour later. An early signal comes a day earlier: the mixed
  window `2026-12-18T13:00:00Z` → `2026-12-19T13:00:00Z` closes at
  `2026-12-19T13:00:00Z` and carries 17 h 51 m 48 s of post-trim traffic.

  **AC7's verdict is judged against a band, not against one sample.** A
  single closed 24-hour window is a noisy estimator of a monthly rate. On
  the **same pre-change build**, six consecutive closed 24-hour windows,
  each read at two clock slices — **twelve reads**, every one exit 0, 24
  buckets, exact boundaries, no dropped tail — read by the owner at
  `2026-12-18T21:30Z` with the shipped script:

  | window (24 h, closed) | 13:00Z slice, GB/month | 19:00Z slice, GB/month |
  |---|---|---|
  | Sat 2026-12-12 → Sun 2026-12-13 | 22.966 | **25.935** |
  | Sun 2026-12-13 → Mon 2026-12-14 | 57.071 | 61.960 |
  | Mon 2026-12-14 → Tue 2026-12-15 | 42.438 | 39.129 |
  | Tue 2026-12-15 → Wed 2026-12-16 | 25.037 | 27.595 |
  | Wed 2026-12-16 → Thu 2026-12-17 | **30.213** | 26.324 |
  | Thu 2026-12-17 → Fri 2026-12-18 | 31.346 | 33.556 |
  | **band (min–max)** | **22.966–57.071** | **25.935–61.960** |
  | **median** | **30.780** | **30.576** |

  The published baseline — "about 30 GB/month measured 2026-12-16" — is one
  sample of that band (the Wednesday 2026-12-16 window, 1,007,092,796 B),
  not the band's centre, so AC7's "at or below 10 GB per month" has to be
  read against the band and against the like-for-like comparator: the
  Saturday-to-Sunday window at the **same 19:00Z clock slice** as the
  published window reads **25.935 GB/month** (864,511,373 B) pre-change, so
  the post-trim window has to clear 10 out of 25.935, not only out of 30.213.
  The retained history bounds how much baseline exists:
  `2026-12-11T19:00:00Z` → `2026-12-12T19:00:00Z` reads **HTTP 406** (outside
  the retained history), while `2026-12-12T01:00:00Z` → `2026-12-13T01:00:00Z`
  reads 18.472 GB/month (615,747,525 B), so the pre-change band extends no
  further back than about `2026-12-12T00:00:00Z`.

  The read is the only surviving witness: the v2 history's lower bound rolls,
  so the per-bucket series has to be carried with the result — it cannot be
  re-derived later. All twelve reads' per-bucket series ship with this
  document as `docs/ops/evidence/neon-egress-band-2026-12-18T2130Z.json`.

- **AC3 and AC4 are measured on the live path** (Runs 4 and 5 above): an
  unchanged task's repeat read transfers no body (`304`, 0 B), and a write to one
  task does not invalidate another task's cached compact read. **AC3's second
  clause is now proven at byte level** — a marker-bearing write moved the payload
  from `83f1cb27…` to `f4c0208e…` at the same length, and a client holding the
  stale validator got `200` with the fresh body rather than `304`. **AC6 (board
  half)** now has two datapoints — the board's list response is byte-identical
  across a 29-minute window — but the claim still needs a pre-change list size
  and a closed egress window, so it stays open.

**Run 1 (pre-deploy, queue reader only) — what it was worth:**

- It compared `agent_task_queue.py` / `classify_task()` only, against the
  detail payload, with the linked-PR set still hydrated from the **detail**
  side — so it could not show that the compact route still produces the same
  linked-PR set once the comment bodies are gone.
- It ran before the structured facts reached production, so the client was
  hydrating 61/61 tasks through the legacy projection path. Verdict identity
  on the fallback path is not evidence for the new path. Run 1 is retained
  here as the pre-deploy record, not as AC5 evidence.

## Reproduce

**The AC3/AC4 behavioural measurement — Run 4 (one read sequence, one write):**

```bash
BASE=https://tasks-api.sindustries.co.nz/api/v1
AUTH="Authorization: Bearer $ROWAN_TASKS_API_APPROVAL_TOKEN"
A=feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c
B=3ce7d26e-61cc-450b-ba07-9ddec8c64f47

etag() { curl -sD- -o/dev/null -H "$AUTH" "$1" | awk '/^etag:/ {print $2}' | tr -d '\r'; }

# 1. AC3, clause 1: an unchanged task's repeat read transfers no body.
ETAG_A=$(etag "$BASE/tasks/$A/workflow-projection")
curl -s -o/dev/null -w '%{http_code} %{size_download}\n' \
  -H "$AUTH" -H "If-None-Match: $ETAG_A" "$BASE/tasks/$A/workflow-projection"   # -> 304 0

# 2. AC4: one write to A only, then the control B's cached read.
ETAG_B=$(etag "$BASE/tasks/$B/workflow-projection")
#    THE WRITE - posts a comment to A and nothing else:
#    curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
#      -d '{"text":"[ac3-ac4-probe] deliberate single write"}' "$BASE/tasks/$A/comments"
curl -s -o/dev/null -w '%{http_code} %{size_download}\n' \
  -H "$AUTH" -H "If-None-Match: $ETAG_B" "$BASE/tasks/$B/workflow-projection"   # -> 304 0
etag "$BASE/tasks/$B/workflow-projection"                                       # -> unchanged
```

**The Run 5 reads — the marker write, the validator's components, the board list:**

```bash
BASE=https://tasks-api.sindustries.co.nz/api/v1
AUTH="Authorization: Bearer $ROWAN_TASKS_API_APPROVAL_TOKEN"
A=feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c
B=3ce7d26e-61cc-450b-ba07-9ddec8c64f47

# 0. AC3, clause 2: a client holding the OLD validator gets the FRESH body.
#    (After the delivery marker 4721f2b7 landed at 2026-12-18T23:34:41Z, the
#    revision moved 31 -> 32 and the payload bytes moved 83f1cb27... -> f4c0208e...
#    while the length stayed 9,857 B. The 29 -> 32 span is the WINDOW between the
#    two reads; it spans three writes - see the revision ladder in Run 5.)
OLD='W/"tasks-projection-v1-29-f10f9947294dd3d4-78c3d40614e7ab92"'
curl -s -o /tmp/a.json -w '%{http_code} %{size_download}\n' \
  -H "$AUTH" -H "If-None-Match: $OLD" "$BASE/tasks/$A/workflow-projection"   # -> 200 9857
shasum -a 256 /tmp/a.json | cut -c1-16                                      # -> f4c0208ea9032709

# 1. AC4: the control's cached read still answers 304 with 0 B.
ETAG_B=$(curl -sD- -o/dev/null -H "$AUTH" "$BASE/tasks/$B/workflow-projection" | awk '/^etag:/ {print $2}' | tr -d '\r')
curl -s -o/dev/null -w '%{http_code} %{size_download}\n' \
  -H "$AUTH" -H "If-None-Match: $ETAG_B" "$BASE/tasks/$B/workflow-projection"   # -> 304 0

# 2. The board list (AC6's board half). The list size is the datapoint.
curl -s -o /tmp/board.json -w '%{http_code} %{size_download}\n' \
  -H "$AUTH" "$BASE/tasks?limit=100"                                             # -> 200 54556
shasum -a 256 /tmp/board.json | cut -c1-16                                       # -> 620fa90ea085183f
#    The count-like component is not the row count: it moves while the body stays
#    byte-identical, so do not read a task count out of it.
#    'status=active' is not a filter the list route accepts - it answers 400:
curl -s -o/dev/null -w '%{http_code} %{size_download}\n' \
  -H "$AUTH" "$BASE/tasks?limit=100&status=active"                               # -> 400 76

# 3. The validator's last component is the CALLER'S scope hash, not a body digest:
#    read a few tasks with ONE credential and compare their last component with
#    their own body digest.
for T in feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c 3ce7d26e-61cc-450b-ba07-9ddec8c64f47 \
         e1fb80f5-01cd-4cd4-9abc-348e5499a02c a40542a6-b868-4224-bb4e-54b7c31a7cc6; do
  curl -sD /tmp/h.txt -o /tmp/b.json -H "$AUTH" "$BASE/tasks/$T/workflow-projection"
  printf '%s %s %s\n' "${T:0:8}" \
    "$(awk '/^etag:/ {print $2}' /tmp/h.txt | tr -d '\r')" \
    "$(shasum -a 256 /tmp/b.json | cut -c1-16)"
done
#    -> every task's last component is 78c3d40614e7ab92 while every body digest differs
#    (one credential -> one scope key -> one last component, on every task)

# 3b. The last component is NOT fleet-wide: read the SAME task with a second
#     credential. The body is byte-identical; only the last component moves.
curl -sD /tmp/h2.txt -o /tmp/b2.json -H "Authorization: Bearer $OTHER_TOKEN" \
  "$BASE/tasks/$B/workflow-projection"
awk '/^etag:/ {print $2}' /tmp/h2.txt | tr -d '\r'   # -> ...-ef926406831221e6 (not 78c3d40614e7ab92)
shasum -a 256 /tmp/b2.json | cut -c1-16              # -> f056f8deaef15267 (byte-identical body)
```

**The last component is caller-specific.** Every command above runs with
`$ROWAN_TASKS_API_APPROVAL_TOKEN`, so it publishes Rowan's scope hash
(`78c3d40614e7ab92`). Run the same commands with your own token and the **last
component will differ** — it is `sha256(scopeKey)[:16]` over your own principal
— while the body, the revision and the second component stay the same. That is
the correct behaviour, not a drift.

**The three-reader differential — Run 2 and Run 3, same script:**

```bash
cd ~/.openclaw/workspace/codebases/sindustries
python3 scripts/ac5-differential.py
# -> <out>/ac5-differential.json   (override the path with AC5_OUT=...)
```

The same script produced both runs, so **re-running it today reproduces Run
3, not Run 2** — production now serves the trimmed build, and the script
measures what production serves. Run 2's own numbers are the dated record in
the Run 2 section above and are not recoverable from a re-run; the prose
figures are re-derivable from the committed artefact's `preTrim` block.

The script imports the readers' own modules (`agent_task_queue.py`,
`pending_tech_design_approvals.py`) and calls the readers' own
`classify_task()` on both the detail and the projection payload, for every
task in the union of the queue set and the scanner set. Check the trigger
first — a run is only admissible when the live server carries the structured
facts:

```bash
curl -s https://tasks-api.sindustries.co.nz/health | jq -r .version
```

**Run 1 — envelope-level check (queue reader):**

```bash
cd ~/.openclaw/workspace/codebases/sindustries
S=agents/skills/ops/tasks-api/scripts/agent_task_queue.py
python3 $S --assignee Rowan --json > detail.json      # detail hydration
TASKS_QUEUE_PROJECTION=1 python3 $S --assignee Rowan --json > projection.json
diff <(jq -S . detail.json) <(jq -S . projection.json)   # envelopes
```

**The `techDesignRef` prose measurement (AC1 exception + AC2 root cause):**

```bash
cd ~/.openclaw/workspace/codebases/sindustries
python3 scripts/ac5-tdref-prose-measurement.py --out docs/ops/evidence/ac5-tdref-prose-measurement-<timestamp>.json
```

The script is **in this repository**, and its artefact sits next to the
document it supports: `docs/ops/evidence/ac5-tdref-prose-measurement-2026-12-18T193439Z.json`,
measured `2026-12-18T19:34:39Z` against server `1b7b737d` (population 62,
0 fetch errors). It implements the split rule **in code** — the first HTTP(S)
URL token (trailing `.,);` stripped), the leading single-token line treated
as a path pointer where no URL is present, and an empty value treated as an
**absent** reference rather than a URL — and it writes `kind` and
`ratioIfShipped` on every row, so an absent field is never counted as a
present URL and the shipped-rule counterfactual stays reproducible.

It measures **both** shapes in one run: the field as the projection ships it
now, and the field as the projection shipped it before the trim (reconstructed
from the detail payload with the reader's own legacy rule). That is what keeps
the pre-trim figures re-derivable after the trim deployed — the prose bytes
(**81,081 B**) and the population (**20 of 62 carry prose**: 19 URL + prose,
1 path + prose, 10 URL only, 32 absent) reproduce exactly; the share and the
aggregate move with the payloads, which grow between measurements (17.5% and
5.17x at this timestamp, against 17.6% and 5.0x at `2026-12-18T13:29:40Z`).

The three-reader differential script now lives in this repository too —
`scripts/ac5-differential.py` (same code path as the Run 2 script, with the
output path overridable through `AC5_OUT`).

The earlier scripts `ac5_tdref_all_0340.py` (first-newline split) and
`ac5_tdref_corrected_0727.py` (prose only when a URL is present) are
**superseded**. The second is the one an earlier revision of this document
cited, and it did not implement the rule this document states — running it
reproduces the *pre-correction* figures, not the published ones.

Measurement dates: Run 1 — 2026-12-18 pre-deploy; Run 2 — 2026-12-18T13:29:40Z
post-deploy (pre-trim build `74867519`); Run 3 — 2026-12-18T19:34:39Z
post-trim (build `1b7b737d`); Run 4 — 2026-12-18T23:30:20Z (one write to
`feb028e2`, one control task); Run 5 — 2026-12-19T00:32:24Z (read-only: eight
projection reads across eight tasks, three board-list reads), with the
byte-level re-measurement at 2026-12-19T00:03:00Z;
`techDesignRef` measurement — 2026-12-18T18:29:33Z
pre-trim and 2026-12-18T19:34:39Z post-trim, on the corrected split (the
superseded first-line split was measured at `2026-12-18T14:33:33Z`).
Neon egress band reads — 2026-12-18T21:30Z (six closed 24-hour windows on
the pre-change build, each read at the 13:00Z and 19:00Z clock slices —
twelve reads, every one exit 0 / 24 buckets / no dropped tail; per-bucket
series in `docs/ops/evidence/neon-egress-band-2026-12-18T2130Z.json`).
Evidence artefacts: `docs/ops/evidence/ac3-ac4-behaviour-2026-12-18T2330Z.json`,
`docs/ops/evidence/ac6-board-list-2026-12-18T2330Z.json`,
`docs/ops/evidence/ac3-clause2-marker-write-2026-12-19T0032Z.json`
(**partly superseded** - see
`docs/ops/evidence/ac3-validator-scope-key-control-2026-12-19T0230Z.json`, which
supersedes that artefact's last-component verdict and its
`unreproducedObservation` block), and
`docs/ops/evidence/ac3-validator-scope-key-control-2026-12-19T0230Z.json`.
Production Tasks API, read-only.
