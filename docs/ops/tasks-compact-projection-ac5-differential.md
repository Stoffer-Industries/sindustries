# AC5 differential — compact projection vs detail hydration

Task `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c` — *Compact task reads for
automation clients (agent-driven Neon egress)*.

**Verdict: identical.** For every task in the live queue task set
queue task sets, the classification computed from the **detail** payload is
identical to the classification computed from the **compact workflow
projection** payload. Zero mismatches, zero fetch errors, zero omissions.

This is the AC5 differential the tech design names
(`docs/specs/agent-compact-task-reads-tech-design.md`, slice 2 verification):
*"a differential run of the readers over the production task set, before and
after, must produce identical verdicts (AC5) and identical classification
output"*. The run happens twice at two levels — the whole reader (queue
envelope) and the per-task classifier — and both are clean.

## Method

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

## Result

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

- **Covers (for the migration that is already live):** the **queue reader's**
  hydration of every task from the compact route preserves every gate verdict
  on the live task set. This is AC5 evidence for slice 2's queue reader.
- **Does NOT cover yet — two checks are outstanding:**
  1. **The slice-2 scanner.** AC5 names both readers. This run compares
     `agent_task_queue.py` / `classify_task()` only;
     `pending_tech_design_approvals.py`'s pending-approval output is not in
     it, so the scanner's verdict (the tagged design URL per task) is
     unmeasured against the compact route.
  2. **The slice-3 URL loss.** The delivery-evidence URLs the queue used to
     extract from the comment body are now a projection fact (`deliveryUrls`).
     The linked-PR set this run hydrates comes from the **detail** payload,
     so this run cannot show that the compact route still produces the same
     linked-PR set — the body-free case is exactly the case slice 3(c)
     changes.
  Slice 1 kept the bodies, so this run exercises neither. AC5 stays
  unchecked until the re-run after slice 4 covers all three.
- **Does not close AC5 yet:** slices 3 and 4 change the projection again
  (comment bodies removed, per-task validator added). The differential must be
  re-run after slice 4 before AC5 is claimed, and the AC stays unchecked
  until then.
- **AC2 is partial here:** the ratio is per task, not a single number. The
  busiest tasks clear the 10x bar comfortably (max 59.5x); the median task is 5.7x. AC2 as written is scoped to
  *the busiest tasks*, so the whole-set aggregate is context, not the claim.

## Reproduce

```bash
cd ~/.openclaw/workspace/codebases/sindustries
S=agents/skills/ops/tasks-api/scripts/agent_task_queue.py
python3 $S --assignee Rowan --json > detail.json      # detail hydration
TASKS_QUEUE_PROJECTION=1 python3 $S --assignee Rowan --json > projection.json
diff <(jq -S . detail.json) <(jq -S . projection.json)   # envelopes
```

The per-task differential imports the same module and calls
`classify_task()` on both payloads; the script is kept with the pass record
under `/Volumes/WD1/tmp/rowan/hb-2026-12-18-1127/ac5_differential.py`.

Measurement date: 2026-12-18 (NZDT). Production Tasks API, read-only.
