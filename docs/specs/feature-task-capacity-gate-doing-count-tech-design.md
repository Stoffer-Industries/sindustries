# Feature-task doing-capacity gate: count undelivered implementation work, not the attention stack

**Task:** `0d017d05-31ba-4409-b7a7-d1b09633ec9d` — "Capacity gate over-counts an implementer's doing tasks (attention-owner filter is a no-op against the tasks-api list route)" (code task, `ready`, priority high, assignee Rowan).

**Supersedes:** the 2026-12-13 design (`docs/specs/feature-task-capacity-gate-doing-count-tech-design.md` on branch `task-0d017d05-capacity-gate-doing-count` @ `17497e54`). That design's `tech_design` approval was **revoked** by Quinn on 2026-12-15T17:19:21Z and its replacement was reviewed **NOT APPROVED** on 2026-12-19T19:51:24Z. The rejected branch is left in place untouched as the audit trail for that decision; this design is on a fresh branch off current `origin/main` (`acd5ed85`), per Quinn's 2026-12-19 delivery-hygiene instruction ("Branch off `origin/main`, not off `8e5564a0`").

**Branch:** `task-0d017d05-capacity-gate-doing-count-v2`
**Worktree:** `/Volumes/WD1/worktrees/rowan/task-0d017d05-capacity-gate-doing-count-v2`
**Repository:** `Stoffer-Industries/sindustries`
**Product spec:** none — this is a code task; the task description is the spec (AC1–AC4 are reproduced verbatim in §7 and are NOT restated as checkboxes here, per the "AC checklist does not belong in a non-implementation PR body" rule).

---

## 1. What changes relative to the 2026-12-13 design

| | 2026-12-13 design | this design |
|---|---|---|
| Root cause claimed | the Tasks API **list route does not project `attentionOwners`**, so the capacity filter is a no-op | **falsified** by Quinn 2026-12-19 §1 — the key IS present on the wire |
| Proposed fix | resolve each candidate's attention owners through the **detail route** | **not needed** — the count must not consult the attention stack at all |
| Live defect measured | none observable (count 1 < limit 2 on 2026-12-19) | **over-count of 2, live, blocking Rowan's whole pipeline** (§2) |
| Counted set | `doing` + assigned + unblocked + attention head == implementer | `doing` + assigned + unblocked + **not yet delivered** |
| Route used for the counted set | list route + detail-route attention resolver | list route for the candidate set, **detail route for delivery evidence only** |

The old design's AC1 guard ("assert no item yields a non-empty `attention_owners`") and AC2 guard ("assert the recorded list payload contains no `attentionOwners` key") assert a **false invariant** and would fail on a freshly captured payload. Neither is carried forward. This design's guards assert the opposite: that the key **is** present and that the count does not depend on it.

## 2. The defect, measured live

Measured against the production Tasks API on **2026-12-22T22:57Z → 2026-12-23T00:0xZ** (Rowan's scoped token, live service, not carried forward from any earlier pass).

**The candidate set.** `GET /tasks?status=doing&limit=10000` → **5 rows**, of which **2 are assigned to Rowan**:

| task | status | blocked | dependencyBlocked | `attentionOwners` |
|---|---|---|---|---|
| `61a4a22b` (delivery-evidence gate in Postgres) | `doing` | false | false | `["Rowan"]` |
| `3870f532` (revoked tech_design attention owner) | `doing` | false | false | `[]` |

**The gate today.** `agents/workflows/feature-task/src/lobster_state.rs`:

- limit — `pub(crate) const IMPLEMENTER_DOING_CAPACITY: usize = 2;` (`lobster_state.rs:64`)
- counted predicate — `pub(crate) fn implementer_doing_capacity_failures` (`lobster_state.rs:126`)
- the attention term — `pub(crate) fn is_actionable_for` (`lobster_state.rs:119`):
  `task.attention_owners.first().map(|owner| owner.trim().eq_ignore_ascii_case(implementer.trim())).unwrap_or(true)`

Applying that predicate to the two live rows:

- `61a4a22b` — head is `Rowan` → `eq_ignore_ascii_case` → **counted**.
- `3870f532` — **empty stack** → `first()` is `None` → `unwrap_or(true)` → **counted**.

**Gate count = 2, limit = 2 → `2 >= 2` → the capacity gate refuses `ready → doing` for every Rowan task**, including this one. The two call sites are `spec_check_ready.rs:235` (feature `ready_checks`) and `spec_check_ready.rs:386` (code-task `code-task-ready-checks`); both are `if let (Some(implementer), Ok(tasks)) = …` over `lobster_state::list_all_active_tasks(&args.base_url)`.

**Both counted tasks are already delivered.** Each carries a valid `[implementer-prs]` comment naming a PR URL, read from the task detail route:

| task | `[implementer-prs]` comment | PR merged |
|---|---|---|
| `61a4a22b` | 2026-12-22T09:00:12.731Z → `…/pull/1300` | 2026-12-22T11:06:02Z (`ee44fc0a…`) |
| `3870f532` | 2026-12-22T19:09:48.157Z → `…/pull/1302` | 2026-12-22T21:33:09Z |

**So Rowan's real in-flight implementation count is 0, and the gate reports 2.** The over-count is not a historical artefact from the 2026-12-14 oscillation: it is live today, it is 2, and it is holding Rowan's entire `ready → doing` pipeline closed. `0d017d05` itself — the task that fixes this gate — is one of the tasks it blocks.

Two distinct failure modes are visible in the two rows, and the fix must close both:

1. **`3870f532` — delivered, attention stack empty.** Delivery is complete; the task waits on Ash's `qa_agent` gate. The stack is empty *because* delivery is complete, and the gate's `unwrap_or(true)` reads that emptiness as "the implementer still owns this". The attention stack is a **routing** stack — it names who acts next, not who still holds implementation work.
2. **`61a4a22b` — delivered, attention stack headed by Rowan.** Its head is Rowan because the delivery handoff has not yet been reconciled. Even a *populated* stack therefore says nothing about whether implementation work remains. Under today's predicate the head of the stack decides the count; under the correct predicate the presence of implementation work decides it.

## 3. Why the old design's fix could never have worked

Quinn measured on 2026-12-19 that `GET /tasks?status=doing&limit=10000` returns rows that **carry** `attentionOwners` (key present, not absent; `["Tom"]` on one row, `[]` on another). Two consequences follow, and both are dispositive:

1. The proposed detail-route attention resolver would have been a **no-op** — no candidate is ever key-absent, so nothing would ever be fetched.
2. The proposed guards would **fail** on a freshly captured payload, because they assert the key's absence.

Deeper than the projection question: **reading a routing stack to answer "how much implementation work does this person hold" is the defect itself**, not a data-shape bug. No projection fix repairs that. The stack changes when routing changes; the workload changes when work is delivered. Those are different signals and the gate was reading the wrong one.

## 4. The fix

### 4.1 The counted set

```
counts_against(implementer, task) :=
    task.id != current_id
 && task.status == "doing"
 && !task.blocked
 && !task.dependency_blocked
 && task.assignee == implementer
 && !delivered(task)
```

`delivered(task)` := the task carries an `[implementer-prs]` (or its `[rowan-prs]` sibling) comment that **names a PR URL**. This is exactly the delivery definition the task's own AC1 states, and exactly the marker the workflow's own delivery-evidence rule already reads.

What is **removed**: `is_actionable_for`. The capacity count no longer reads `attentionOwners` at all. The predicate becomes a function of the work — it moves when a task delivers or changes status, and it moves for no other reason. That also makes AC3 structurally true rather than incidentally true: there is no attention-owner read left in the count for a reconciliation to perturb.

### 4.2 Delivery evidence needs the detail route

`list_all_active_tasks` (`lobster_state.rs:88`) reads `/tasks?status={open,ready,doing,acceptance}&limit=10000`. The list route does not project comment bodies, so `Task::comments` (`main.rs:246`) is empty for every row that comes from the list. Delivery evidence lives in comments, so the counted set needs **one detail read per candidate**.

This is bounded by construction: the candidates are the implementer's `doing` tasks only — **2 rows today** — not a board scan. The existing `api_client::api_get_task(base_url, task_id) -> Result<Task>` (`api_client.rs:176`) already does this read, already unwraps the `{"data": …}` envelope, and already authenticates with the lobster service credential. **No new auth code, no new endpoint, no new service.**

### 4.3 New code — `agents/workflows/feature-task/src/lobster_state.rs`

- `pub(crate) fn is_delivered(task: &Task) -> bool` — pure; scans `task.comments` for a delivery marker that names a PR URL. Uses the existing `comment_text` helper (`lobster_state.rs:154`).
- `pub(crate) fn resolve_delivery_state(fetch, tasks, implementer, current_id) -> (Vec<Task>, Vec<String>)` — for each candidate (after the existing `status`/`blocked`/`dependencyBlocked`/`assignee` filter, before the delivery test), fetch the detail route and replace that candidate's `comments`. Takes an injectable fetcher (`Fn(&str) -> Result<Task>`) so the test suite exercises it against a recorded production payload with no network in CI. Returns the warning list.
- `implementer_doing_capacity_failures` — swap `is_actionable_for(task, implementer)` for `!is_delivered(task)`; take the warning list so the gate can surface it.

Both call sites (`spec_check_ready.rs:235`, `spec_check_ready.rs:386`) change from `implementer_doing_capacity_failures(&tasks, current_id, implementer)` to the resolved candidate set, and pass the warnings to the stage's warning surface.

### 4.4 Failure policy — count the candidate and warn

Quinn's Q1 answer from the 2026-12-13 approval is carried forward unchanged and still holds: on a detail-route failure, **count the candidate** (err toward blocked — a capacity limit must not be released by a transport blip) and put the warning on the gate's **own warning surface**, naming the unresolved task id, so an operator can read "counted because its delivery evidence could not be read" rather than a bare number.

The warning must stay **off** the failure string. That string is byte-identical — `analytics.rs` classifies on its substrings and the lobster stores it as `failureFingerprint` — so only the **number** may move (2 → 0), never the wording.

### 4.5 One marker vocabulary

The delivery markers are the same ones the platform already owns: `[implementer-prs]` and `[rowan-prs]`, part of the 9-marker evidence vocabulary that the delivery-evidence rule reads and that now also lives in Postgres as `delivery_evidence_blocks_qa` (`services/tasks-api/prisma/migrations/20261222090000_delivery_evidence_gate_function/migration.sql`, from task `61a4a22b` / PR #1300).

**Risk of a second source of truth, and the mitigation.** The Rust gate would hold its own copy of a 2-marker subset of a vocabulary whose canonical home is SQL. That is the same drift shape task `7db08a30` already hit once, so the mitigation is mechanical, not prose: the crate's marker list lives in **one constant**, and a unit test pins that constant against the server's own source using `include_str!` on the migration file — the same mechanism `spec_check_ready.rs` already uses to pin the stack shape against `taskAttentionOwners.ts` (recorded in `docs/systems/tasks.md`). If the SQL vocabulary changes and the Rust copy does not, the test fails.

**The crate's rule is STRICTER than the server's clause, and the divergence is deliberate — recorded here so the two copies cannot drift apart unseen.** The server's clause (`migration.sql:69-71`) splits the comment body into lines with `regexp_split_to_table` and treats a **line-start marker as delivery evidence full stop** — it requires no PR URL at all. The crate requires more: the marker line must ALSO name a parseable PR URL, **on that same line** (`lobster_state.rs::is_delivered`).

The divergence is conservative in the one direction that matters. The crate's delivered set is a **subset** of the server's, so the crate can only ever count **more** tasks against the capacity limit, never fewer — a slot is released only when the marker line itself names the PR. It can never release a slot the server would keep held.

Two cases follow from that, and only one of them was a bug:

- **A marker line that names no PR.** The server reads delivery; the crate does not. Conservative — the crate counts the task, so the gate refuses more, not less. Not a bug.
- **A marker line that names no PR, plus an unrelated PR URL quoted elsewhere in the same comment.** The server reads delivery; the crate must too, and the crate originally did NOT — `is_delivered` matched the PR URL against the **whole comment body** while finding the marker line-scoped. That mismatch read as DELIVERY in the crate, so the gate failed **open** and released a capacity slot on a stranger's URL. **This was a bug, and it is fixed here:** the URL must be on the marker line, and `is_delivered_requires_the_pr_url_on_the_marker_line` pins the error direction so it cannot regress.

The mechanical mitigation is the vocabulary pin, extended to the clause's **shape**: `delivery_marker_vocabulary_matches_the_server_sql` pins the marker strings, and `the_server_delivery_clause_is_line_scoped` pins the server clause's line-scoped construction (the body is split into lines and the marker is matched at the start of a line). If the server's clause is rewritten, the pin fails and the crate's rule is re-derived rather than drifting.

The alternative — asking the Tasks API for the derived delivery state — is **rejected**: it needs either a new route or a change to the list-route projection, i.e. a `services/` change, which AC4 forbids and which would create a Fly release and a merge hold. See §8.

### 4.6 Egress: this fix must not re-create the Neon problem

Task `61a4a22b` measured ~3.66 GB of raw comment-body text crossing the wire in 12 days because the **list route** joined marker-matching comment bodies on every heartbeat (~9 GB/month projected). The instinct "avoid detail reads" is exactly what produced the two rejected designs, so the bound is stated explicitly:

- This change adds detail-route reads for **the implementer's `doing` candidates only** — 2 rows today — and **never** for a board scan.
- It does **not** touch the list route's projection (AC4), so the bulk comment join removed by PR #1300 stays removed.
- Added egress per sweep: one task's comment thread per candidate — kilobytes against a measured multi-GB background.
- The counted set stays a handful of rows; the expensive thing this design avoids is not "reading details", it is "reading details for everything".

## 5. Scope — files touched

| file | change |
|---|---|
| `agents/workflows/feature-task/src/lobster_state.rs` | new `is_delivered`, new `resolve_delivery_state`; predicate change in `implementer_doing_capacity_failures` |
| `agents/workflows/feature-task/src/spec_check_ready.rs` | the two capacity call sites (`:235`, `:386`) resolve delivery state and pass warnings |
| `agents/workflows/feature-task/src/api_client.rs` | **no change expected** — `api_get_task` already exists at `:176` |
| `agents/workflows/feature-task/src/tests_integration.rs` | fixture-backed integration test for the counted set (the `implementer_capacity_*` tests live here today) |
| `agents/workflows/feature-task/fixtures/` | one recorded, value-redacted production payload (see §6) |
| `docs/systems/tasks.md` | capacity-gate section: counted-set rule, delivery marker, failure policy |

**No file under `services/`.** No new route, table, migration, model, cron, Lobster stage, skill or `.openclaw` change. No Fly release, no merge hold.

## 6. Test plan

**Fixture hygiene (carried forward from Quinn's 2026-12-13 refinement, with the false-invariant guards removed).** One recorded production payload is committed, **value-redacted**: `id` → deterministic synthetic uuid5-shaped uuid, `assignee` / `attentionOwners` → placeholder names with the array kept non-empty, `title` / `description` / `comments` → placeholders except the **marker structure** the test depends on, `specChecksum` → placeholder. The wire **shape** is preserved verbatim: key presence/absence, array emptiness, uuid format. No live identifier, name or task content enters the repo. The committed fixture is **frozen**, so its test is a hermetic shape assertion about the recording — the **recorder** is the live detector and refuses to write a fixture whose shape contradicts the claim.

**Unit tests** (in-crate):

1. `is_delivered` returns true for a task whose comments contain `[implementer-prs] <PR URL>` and false for a task whose comments contain a checklist marker but no delivery marker — the negative control.
2. `is_delivered` returns false for a task whose `[implementer-prs]` comment carries **no PR URL** (the third case AC2 names).
3. `resolve_delivery_state` replaces a candidate's empty `comments` with the detail route's, and leaves a non-candidate untouched.
4. `resolve_delivery_state` on a detail-route failure: the candidate is **counted** (not silently dropped) and a warning naming the task id is produced.
5. The marker constant equals the marker set in the server's SQL vocabulary, pinned via `include_str!` (§4.5).

**Integration test** (fixture-backed, in `tests_integration.rs`):

6. The counted set over the recorded payload is exactly the expected set — a delivered task is **not** counted; an undelivered task assigned to the implementer **is** counted; a task whose attention head is another person but which has **not** delivered **is** counted.
7. **Attention-stack independence**: the same recorded payload, with and without an attention-owner reconciliation applied, yields the **same count** (AC3). The count is now structurally independent of the stack, and the test pins that.
8. The gate's reported count equals a count derived independently over the same candidate set and the same rule.

**Live verification after merge (not a substitute for the unit tests):** re-read the production candidate set through the detail route and confirm the reported count for Rowan is the true undelivered count, and that `0d017d05` (and any other Rowan task at `ready`) is no longer refused by the capacity gate.

**Quality gates:** `cargo test --manifest-path agents/workflows/feature-task/Cargo.toml` and `cargo clippy --manifest-path agents/workflows/feature-task/Cargo.toml --all-targets -- -D warnings` must exit zero locally; CI runs the same suite (`feature-task-workflow-tests`, `feature-task clippy`). **No E2E test** — the subject is a Rust gate reading a JSON payload; the highest-fidelity check is the recorded production payload plus one live run. Recording the reason here as the skill requires.

## 7. AC verification matrix

The AC text lives on the task and the evidence will live in the implementation PR body. This matrix maps each AC to its planned verification **before** implementation starts.

| AC | what it requires | planned verification |
|---|---|---|
| **AC1** | the counted set depends on the work, not the attention stack: `doing` + assigned + not blocked + not dependencyBlocked + **not yet delivered**, where delivered = an `[implementer-prs]` comment naming a PR URL; a delivered task consumes no slot whoever its attention row names; an undelivered task consumes a slot even if its head names someone else; the gate's count equals an independently derived count over the same candidate set and rule | integration test 6 + test 8; live verification after merge (§6) |
| **AC2** | the capacity filter is exercised against the **real Tasks API payload shape**, not a hand-built `Task` struct; covers all three named cases — undelivered task whose head is another person **is** counted, delivered task is **not** counted, task whose `[implementer-prs]` comment carries no PR URL is **not** counted as delivered; the existing `implementer_capacity_ignores_assigned_tasks_actioned_by_other_attention_owners` unit and integration tests are updated to the new counted-set rule and stay green | fixture-backed integration test 6 (updated existing tests) + unit tests 1 and 2; the recorded payload is the shape, not a hand-built struct |
| **AC3** | reconciling a task's attention-owner stack — with no change to status or delivery state — does not change the capacity count | integration test 7. **Structurally satisfied**: after this change the count does not read `attentionOwners` at all, so no reconciliation can perturb it. The test pins that property rather than the coincidence it used to be |
| **AC4** | the change set contains **no file under `services/`**; the candidate reads go through the existing Tasks API detail route, so no new wire field and no service change is needed, no Fly release is created, and no merge hold applies; if the list route is changed for any reason, the PR body names the Fly release and the deploy explicitly | `git diff --name-only origin/main...HEAD \| grep '^services/'` is empty; the PR body states that the list route is untouched. If that check ever fails, the PR body must name the release and the deploy — see §8 for why that is the one change that would reopen this |

## 8. Risks, tradeoffs, and what is deliberately out of scope

**Risks.**

1. **A task that delivered but whose delivery PR was abandoned.** The marker, not the PR state, is the delivery signal — consistent with the workflow's own delivery-evidence rule, which reads the same marker. A stale marker would under-count. Acceptable: the delivery-evidence gate and the capacity gate then agree, which is the property that matters (one vocabulary, one meaning).
2. **The marker vocabulary now exists in two places** (SQL and Rust). Mitigated mechanically in §4.5, not by prose.
3. **The detail read adds a network call to a gate that previously made none.** Bounded at the implementer's `doing` count; a failure is handled by the count-and-warn policy, never by dropping a candidate.
4. **The gate's number changes from 2 to 0 for Rowan.** That is the point, and it unblocks `ready → doing` for Rowan's tasks. It is a real behaviour change on a live gate and must be called out in the PR body.

**Deliberately out of scope.**

- **The adjacent list-route-failure hole.** Both capacity call sites are `if let (Some(implementer), Ok(tasks)) = …` — a list-route outage means the capacity check is **skipped entirely**, i.e. the gate fails **open** on exactly the condition where it matters. Quinn identified this on 2026-12-13 and directed it to be filed as its own task rather than folded into this change. It stays out; the PR body names it so it is not lost.
- **`IMPLEMENTER_DOING_CAPACITY = 2` itself.** That constant is Tom's decision (the 2026-12-13 approval said so explicitly: "it does not change `IMPLEMENTER_DOING_CAPACITY` — that is Tom's decision"). This change does not touch it.
- **Any `services/` change**, including adding a delivery-state field to the list-route projection. It would be the architecturally tidier shape — a derived boolean per task, no detail reads at all — but it violates AC4, creates a Fly release and a merge hold, and re-opens a platform deploy during the egress-reduction push. Named here so the tradeoff is visible rather than discovered later.

## 9. Open questions for Quinn

1. **Delivery marker set.** Confirm the counted set treats `[implementer-prs]` and `[rowan-prs]` as the delivery markers, and that a comment carrying the marker but **no PR URL** does not count as delivered (AC2's third case says exactly that; this design keeps it).
2. **The vocabulary pin.** Is pinning the Rust marker constant against the SQL migration via `include_str!` acceptable, or should the canonical vocabulary move entirely to the Tasks API so there is literally one copy?
3. **Adjacent list-route-failure hole.** Confirm it stays a separate task (per your 2026-12-13 direction) rather than widening this change.
4. **The behaviour change.** The gate's Rowan count goes 2 → 0 on merge, which unblocks Rowan's `ready → doing` promotions. Confirm that is the intended reading of AC1 before implementation starts.

## 10. Milestones

- **M1** — recorder + redacted fixture + failing integration test (counted set as specified).
- **M2** — `is_delivered`, `resolve_delivery_state`, predicate swap, both call sites, warnings off the failure string, marker pin test.
- **M3** — `docs/systems/tasks.md` capacity-gate section, system-spec update, PR body with the AC matrix and the §8 "out of scope" names, draft → ready-for-review.

M1–M3 land as one PR; the system spec ships in the implementation PR, not as a follow-up.

## 11. `.openclaw` boundary

None. No change under `~/.openclaw/`. No `[openclaw-needed]` comment is required.
