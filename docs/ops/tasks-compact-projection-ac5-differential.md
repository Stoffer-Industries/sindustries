# AC5 differential — compact projection vs detail hydration

Task `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c` — *Compact task reads for
automation clients (agent-driven Neon egress)*.

**Verdict: IDENTICAL — measured on the live path.** For every task in the
production task set, every gate verdict computed from the **detail** payload
is identical to the verdict computed from the **compact workflow projection**
payload. Zero mismatches across four gates, zero fetch errors, zero
omissions.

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

Run 1 was correct and worthless: the compact route existed, but it did not yet
carry the derived facts, so both sides of the comparison walked the legacy
projection and the measurement proved nothing about the change. The trigger
for an admissible run is `projectionCarriesFacts > 0` on every compared task,
and that only became true when the slice-3 build reached production.

---

## Run 2 — production, post-deploy, three readers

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

### AC1 holds live — the projection carries no comment text

The projection's key set (21 keys) contains no comment-thread key. The two
comment-derived fields are **fact objects**, not prose:
`latestDeliveryComment` and `latestProgressComment` each carry
`{author, createdAt, deliveryUrls, id, kind, markerClass,
reportsMissingDelivery}` — and `text` length **0** on every task in the set.

So an automation client can learn stage, owner, workflow gates, dependency
state, delivery-evidence presence, tech design and tech-design-waiver
presence — with no comment text — from the compact route. The pre-deploy probe
that found comment bodies in the projection is no longer true of production.

### Sizes (production, Run 2)

| measure | value |
|---|---|
| total detail bytes over the 61 tasks | 2,304,249 B |
| total projection bytes over the 61 tasks | 460,871 B |
| aggregate ratio | 5.0x |
| busiest task `7f3ba2e1` | 551,323 B → 6,115 B (**90.2x**) |
| `536e04fc` | 248,298 B → 8,912 B (27.9x) |
| `5279b310` | 139,264 B → 8,761 B (15.9x) |
| this task `feb028e2` | 110,462 B → 9,857 B (**11.2x**) |
| smallest ratio (`dd239173`, a near-empty 7 kB task) | 7,163 B → 6,206 B (1.15x) |

AC2 is scoped to *the busiest tasks*, and those clear the 10x bar with room
(90.2x / 27.9x / 15.9x / 11.2x). The 1.15x floor is a near-empty task with
almost no comment thread left to remove — it is not a counterexample to AC2,
and it is the honest shape of the distribution: the ratio scales with how much
comment text the task actually had.

### Script

`/Volumes/WD1/tmp/rowan/ac5_differential_v3_0227.py`, output
`/Volumes/WD1/tmp/rowan/ac5-differential-2026-12-19-0227.json`. It imports the
readers' own modules and calls the readers' own `classify_task()` on both
payloads; the summary block carries every number in the tables above.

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

## What this does and does not close

**Run 2 (post-deploy, three readers) — what it closes:**

- **AC5 is measured on the live path.** All three readers named by the tech
  design — the queue classifier, the pending-approval scanner, and the
  slice-3 fact reader — produce identical verdicts on the production task
  set, with the client hydrating 61/61 tasks from the compact route and
  taking the structured-facts path on 61/61. Nothing fell back to the detail
  route, so the comparison is the one the client actually experiences.
- **AC1's "no comment text" clause is measured, not asserted.** The
  comment-derived fields are fact objects with `text` length 0 on every task,
  and the projection ships no comment-thread key at all.
- **AC2's size bar holds for the busiest tasks** — 90.2x on the busiest task,
  27.9x / 15.9x / 11.2x on the next three. The aggregate over the whole set
  is 5.0x, and the floor is 1.15x on a near-empty task; AC2 is written against
  *the busiest tasks*, so the aggregate is context, not the claim.

**Still outstanding — not closed by this document:**

- **AC6 (egress half) and AC7 (production Neon egress).** The measurement
  window must start at the change, not at the plan. Anchored on the deploy
  completion `2026-12-18T13:09:16Z`, the window runs to `2026-12-20T13:09:16Z`
  (24 hourly buckets) and cannot be closed before then:

  ```bash
  cd ~/.openclaw/workspace/codebases/sindustries
  node scripts/read-neon-egress-window.mjs \
    --from 2026-12-19T13:09:16Z --to 2026-12-20T13:09:16Z --expect-buckets 24 --json
  ```

- **AC6 (board half) and AC3/AC4** are behavioural claims about the board
  list route, conditional reads and scoped invalidation; they are not
  differential-verdict claims and are not measured here.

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

**Run 2 — the three-reader differential (admissible):**

```bash
cd ~/.openclaw/workspace/codebases/sindustries
python3 /Volumes/WD1/tmp/rowan/ac5_differential_v3_0227.py
# -> /Volumes/WD1/tmp/rowan/ac5-differential-2026-12-19-0227.json
```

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

Measurement dates: Run 1 — 2026-12-18 pre-deploy; Run 2 — 2026-12-18T13:29:40Z
post-deploy. Production Tasks API, read-only.
