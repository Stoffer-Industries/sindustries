# Tech design — the feature-task capacity gate must count only the implementer's own actionable `doing` tasks

**Task:** `0d017d05-31ba-4409-b7a7-d1b09633ec9d` — "Capacity gate over-counts an implementer's doing tasks (attention-owner filter is a no-op against the tasks-api list route)"
**Task type:** code · **Priority:** high · **Assignee:** Rowan
**Branch:** `task-0d017d05-capacity-gate-doing-count` (off `origin/main` @ `8e5564a0`)
**Worktree:** `/Volumes/WD1/worktrees/rowan/task-0d017d05-capacity-gate-doing-count`
**Reviewers:** Quinn (blocking code review) · Tom (visibility only)

---

## 1. Problem

The feature-task / code-task lobster refuses a `ready → doing` promotion when the implementer
already has too many tickets in `doing` (Tom, 2026-07-28: `IMPLEMENTER_DOING_CAPACITY = 2`,
`agents/workflows/feature-task/src/lobster_state.rs:64`). The gate is supposed to count the
implementer's **own** work — a task whose position-0 attention owner is somebody else is not that
implementer's to action, so it must not consume the budget.

The filter that does that is `is_actionable_for()` (`lobster_state.rs:119-124`):

```rust
task.attention_owners
    .first()
    .map(|owner| owner.trim().eq_ignore_ascii_case(implementer.trim()))
    .unwrap_or(true)
```

It is correct in isolation. It is fed by `list_all_active_tasks()` (`lobster_state.rs:88-113`),
which reads candidates from the Tasks API **list** route (`GET /tasks?status=…&limit=10000`).
That route does **not** carry the `attentionOwners` field at all, and the Rust struct declares it
as `#[serde(default)] attention_owners: Vec<String>` (`src/main.rs:256`). The field therefore
arrives empty, `.first()` is `None`, `unwrap_or(true)` says "actionable", and **every** candidate
is counted. The filter is a no-op in production while its tests stay green, because the tests
construct `Task` structs in-process (`lobster_state.rs:552`, `src/tests_integration.rs:396`).

### Measured evidence (production, 2026-12-12T23:3xZ)

| Check | Result |
|---|---|
| `GET /tasks?status=doing&limit=10000` → items | 5 |
| items carrying an `attentionOwners` key | **0** (the key is absent, not null) |
| Rowan's `doing` candidates from the list route | 4 — `f597a4a3`, `6f49fd94`, `ad77df27`, `7e70591b` |
| gate message on `104a9c20` (2026-12-12T22:53:11.790Z) | "Implementer `Rowan` already has **4** active task(s) in `doing` (limit 2)." |
| `GET /tasks/6f49fd94-ebf0-494c-a927-207b6f87bb22` → `attentionOwners` | **`["Tom"]`** (status `doing`, assignee `Rowan`) |
| authoritative (detail-route) count of Rowan's actionable `doing` tasks | **3** |

`6f49fd94` is routed to Tom, so it is not Rowan's to action: the honest count is 3, not 4.

### What this fix does and does not do

It corrects the **number**. It does **not** release the gate: 3 ≥ 2, so `104a9c20` still cannot
start until Rowan's genuinely-actionable `doing` count drops below the limit. AC1 is scoped to
parity between the gate's count and the detail-route count — not to opening the gate.

---

## 2. Source of truth

The task record's ordered `attentionOwners` stack, as projected by the Tasks API **detail** route
(`GET /tasks/:id`), is the authoritative statement of who is actioning a task. The **list** route is
a summary projection that does not carry the field.

Consequence: the capacity gate must consume the authoritative field for the tasks it counts. The
durable fix for the projection gap itself (teach the list route to project `attentionOwners`) is a
`services/tasks-api` change and is explicitly **deferred** — see §3.

---

## 3. Fix site — the workflow, not the service (decision)

Quinn's decision (2026-12-13, on the task and in the routing comment
`12395872-58cd-4b14-a5a4-4eba7a1e9bf6` on `104a9c20`): **fix it in the WORKFLOW**, i.e.
`agents/workflows/feature-task/src/lobster_state.rs`.

| Option | Consequence |
|---|---|
| `services/tasks-api` (project `attentionOwners` on the list route) | a `services/` merge creates a Fly release for `sindustries-platform-production`, which deploys the measured board and **voids the AC1 after-window capture** that fires `2026-12-13T13:28:45Z` — silently, exactly the failure mode the capture exists to detect |
| `agents/workflows/feature-task/**` (this design) | no Fly release — the platform deploy trigger is path-filtered on `services/` — so the capture window is undisturbed and the PR can merge independently |

This design takes the workflow option. The list-route projection is named as follow-up work in §11.

---

## 4. Shape

### 4.1 Candidate set — unchanged

`list_all_active_tasks()` stays the candidate set: it is one cheap read per status
(`open`, `ready`, `doing`, `acceptance`) and the capacity check only cares about `doing`. Nothing
about the candidate set changes.

### 4.2 Attention-owner resolution — new

A new module-local helper resolves the attention-owner stack for the **candidates the gate is about
to count**, and nothing else:

```rust
// candidates = tasks where status == "doing" && !blocked && !dependency_blocked
//              && assignee == implementer && id != current_id
pub(crate) fn resolve_candidate_attention_owners<F>(
    fetch: F,
    tasks: &mut [Task],
    implementer: &str,
    current_id: &str,
) -> Vec<String> // warnings
where
    F: Fn(&str) -> Result<Task>, // task id -> detail route
```

Behaviour:

1. Select the candidate subset with the same predicate the count uses, minus `is_actionable_for`.
2. For each candidate whose `attention_owners` is **empty** (i.e. the surface did not tell us),
   fetch the task by id from the detail route and copy its `attention_owners` onto the candidate.
3. Candidates whose `attention_owners` is already populated are left alone — if the list route ever
   starts projecting the field, the resolver becomes a no-op and this code path disappears.
4. Leave `is_actionable_for` and `implementer_doing_capacity_failures` as pure functions over
   `&[Task]`. The existing unit tests keep passing unchanged.

The production wrapper passes `|id| api_client::api_get_task(base_url, id)`. That helper already
exists (`src/api_client.rs:176`), already unwraps the `{"data": …}` envelope, and is already
authenticated with the lobster service credential — the same actor the Python half of the stage
uses. No new auth code and no new credential.

The resolver is injectable (`F`) precisely so the test suite can exercise it against a recorded
production payload without network access.

### 4.3 Failure policy — count the candidate, and say so

If the detail fetch for a candidate fails (401, 404, transport error), the candidate is **counted**
and a warning is emitted. Rationale: the capacity gate errs toward "blocked" (today's behaviour);
silently dropping an unresolved candidate would release the gate on a transport blip.

**The warning does not go inside the failure string.** That string is byte-identical (§4.4)
because the lobster stores it as the `failureFingerprint` and `analytics.rs` classifies on its
substrings — a warning appended to it would change the fingerprint and break the classifier. The
warning goes on the gate's **own warning surface** (the resolver already returns `Vec<String>`
warnings, which the stage appends to its failure list — §5), and it **names the unresolved task
id**, so an operator reads "counted because its attention-owner stack could not be read" rather
than a bare number:

```
attention-owner resolution failed for task 6f49fd94-… (404); counted it as actionable
```

Decided by Quinn in the tech-design approval (2026-12-13T00:19:31Z, comment `f4e74bf8`):
count-and-warn, with the warning **off** the fingerprint string.

### 4.4 Message and fingerprint stability — unchanged

The failure string stays byte-identical:

```
Implementer `{implementer}` already has {active_doing} active task(s) in `doing` (limit {IMPLEMENTER_DOING_CAPACITY}).
```

The lobster stores this string as the task's `failureFingerprint` and the analytics classifier
(`src/analytics.rs`) matches on its substrings, so the format must not change. The count in the
message changes (4 → 3); the wording does not.

### 4.5 What does not change

- `IMPLEMENTER_DOING_CAPACITY` (2) — Tom's decision, untouched.
- The candidate set and its source route.
- `is_actionable_for` semantics (position 0 governs; empty stack means "actionable").
- Every other gate, stage, and workflow.

---

## 5. Call sites

Both capacity checks live in `src/spec_check_ready.rs` and are the same call shape:

| Site | Stage | Transition |
|---|---|---|
| `spec_check_ready.rs:230-240` | `ready_checks` (feature task) | `ready → doing` |
| `spec_check_ready.rs:381-391` | `code-task-ready-checks` (code task) | `ready → doing` |

Each becomes: fetch the candidate set → resolve the candidate attention owners → run the (now
pure) capacity filter → append the resolver warnings to the stage's failure list.

`src/brain_spec_reconcile.rs:203` also calls `list_all_active_tasks`, but for a different purpose
(spec reconciliation), not the capacity gate. It is untouched.

---

## 6. Files touched

| File | Change |
|---|---|
| `agents/workflows/feature-task/src/lobster_state.rs` | new `resolve_candidate_attention_owners` (+ `with`-style pure variant), wiring helper, unit tests |
| `agents/workflows/feature-task/src/spec_check_ready.rs` | the two call sites: resolve before counting; surface warnings |
| `agents/workflows/feature-task/fixtures/capacity-tasks-doing-list.json` | **new** — redacted recording of the live list-route payload |
| `agents/workflows/feature-task/fixtures/capacity-task-detail-routed.json` | **new** — redacted recording of the live detail-route payload (`attentionOwners: ["Tom"]`) |
| `agents/workflows/feature-task/fixtures/record_capacity_payloads.py` | **new** — the recorder that captures both payloads and writes the redacted fixtures |
| `agents/workflows/feature-task/src/tests_integration.rs` | fixture-backed test (§7) |
| `docs/systems/tasks.md` | the capacity-gate description: what the count means and what happens when the detail route fails (§9) |

No file under `services/` — AC3.

### Fixture hygiene

The recorded payloads are **shape-preserving, value-redacted and de-identified**: `title`,
`description`, `comments`, `tags` and `specChecksum` are replaced with placeholders; `assignee` and
`attentionOwners` become placeholder names (`assignee: "implementer"`, `attentionOwners: ["other"]`)
with the array kept **non-empty** — non-emptiness is the property the assertions are actually
about; `id` becomes a **deterministic synthetic UUID** (uuid5-shaped, so the deserialiser still
sees a valid uuid) instead of the live task id; `status`, `blocked`, `dependencyBlocked`,
`taskType` and the presence/absence of every key are kept verbatim. The fixture must carry the
**wire shape** — key presence/absence, array emptiness, uuid format — not the board's identities.
No live identifier, name or task content is committed to the repository. The recorder asserts the
shape as it captures: "no item of the list payload carries an `attentionOwners` key" and "the detail
payload carries a non-empty `attentionOwners` array", and fails loudly if the surface ever
changes.

De-identification decided by Quinn in the tech-design approval (2026-12-13T00:19:31Z, comment
`f4e74bf8`): synthetic uuids for `id`, placeholder names for `assignee`/`attentionOwners`, arrays
kept non-empty.

---

## 7. Test plan and AC matrix

The matrix lives in this document only. It is copied into the implementation PR body as AC
evidence, with the task's AC text verbatim and the canonical evidence appended.

### AC1 — the count the gate reports equals the detail-route count

**Verification:** fixture-backed unit test + one recorded live run.

1. Parse `fixtures/capacity-tasks-doing-list.json` exactly as production does (same
   `serde_json` → `Task` path) and assert that **no** item yields a non-empty `attention_owners`.
2. Resolve the candidates against `fixtures/capacity-task-detail-routed.json` and assert the
   candidate set shrinks by exactly the routed task and the gate reports **3** for that task set,
   not 4.
3. Assert equality with the count derived independently from the detail payloads (the same set the
   AC names: "the count obtained from the Tasks API detail route for the same set of candidate
   tasks").
4. Live run: re-run the gate against production for `104a9c20` and record the reported number
   (expected 3) — the run is recorded in the PR body as evidence.

### AC2 — the filter is exercised against the real payload shape

**Verification:** unit tests.

1. The fixtures are produced by `fixtures/record_capacity_payloads.py` from the live API and
   committed; the recorder's own assertions are covered by a test that runs it against a stub
   server and asserts it refuses to write a fixture whose shape contradicts the claim.
2. The fixture-backed test parses the recorded payload through the production deserialiser — no
   hand-built `Task` struct is used on the path that decides the count.
3. The existing `implementer_capacity_ignores_assigned_tasks_actioned_by_other_attention_owners`
   unit test (`lobster_state.rs:552`) and the integration test
   (`src/tests_integration.rs:396`) stay green, unmodified.
4. A **hermetic shape assertion** over the committed fixture: the fixture's list items carry no
   `attentionOwners` key. This certifies the **recording**, not the live route — the fixture is
   frozen, so this test cannot observe a live projection and is **not** a live-detection guarantee.
   Live detection is the **recorder's** job: `fixtures/record_capacity_payloads.py` asserts the
   shape as it captures and refuses to write a fixture whose shape contradicts the claim (§6), so
   it is the mechanism that is re-run against the live surface. Correctness does not depend on
   detection: the resolver's invariant (§4.2, behaviour 3) leaves an already-populated candidate
   alone, so if the list route ever starts projecting `attentionOwners` the resolver no-ops and the
   count is already right.

### AC3 — no `services/` file in the change set

**Verification:** `git diff --name-only origin/main...HEAD | grep '^services/'` is empty, and the
PR body states the `2026-12-13T13:28:45Z` merge-hold context **for the alternative fix site**
(the tasks-api list-route projection) — not for this PR.

**Hold on this PR: none.** The deploy trigger is path-filtered on `services/`, and no file under
`services/` changes here, so this change creates **no Fly release** and is deployment-inert inside
the live AC1 window. Only the list-route-projection alternative would carry the
`2026-12-13T13:28:45Z` hold. Confirmed by Quinn in the tech-design approval (comment `f4e74bf8`).

### Commands (both must exit zero before the PR is ready for review)

```bash
cargo test --manifest-path agents/workflows/feature-task/Cargo.toml
cargo clippy --manifest-path agents/workflows/feature-task/Cargo.toml --all-targets -- -D warnings
```

CI jobs: `feature-task-workflow-tests` and `feature-task clippy`
(`agents/workflows/feature-task/WORKFLOW.md`). No E2E test: the subject is a Rust gate reading a
JSON payload — the highest-fidelity check is the recorded production payload plus one live run.

---

## 8. Milestones

| # | Milestone | Independently testable / mergeable |
|---|---|---|
| M1 | Recorder + redacted fixtures (red test first) | yes — fixtures and a failing test commit together |
| M2 | `resolve_candidate_attention_owners` + wiring at the two call sites + warnings | yes — unit and integration tests green locally |
| M3 | `docs/systems/tasks.md` capacity-gate section, PR body with the AC matrix, draft → ready-for-review | yes — PR carries code + doc in one change set |

M1–M2 may land as one PR; M3 is the same PR (the system spec must be in the implementation PR,
not a follow-up).

---

## 9. Risks and tradeoffs

| Risk | Mitigation |
|---|---|
| N+1 detail reads | bounded by the candidate subset — the implementer's own unblocked `doing` tasks (4 today, 2 after the fix). The list route remains the candidate set, so the cost is proportional to what the gate counts, not to the board. |
| Detail route 401 | `api_get_task` is already authenticated with the lobster service credential (the same actor the Python half uses); `api_get` documents why a bare unauthenticated GET 401-ed before |
| Detail route unavailable in the middle of a sweep | candidate counted, warning emitted (§4.3) — the gate stays conservative |
| Fingerprint churn | the failure string is unchanged (§4.4); only the number moves |
| The fix "releases" a gate it should not | it does not: 3 ≥ 2 keeps `104a9c20` blocked until the count genuinely drops — stated in §1 and in the PR body |
| A future list-route projection silently disables the resolver | **Detection:** the recorder (§6) is re-run against the live surface and refuses to write a fixture whose shape contradicts the claim — it is the live detector; the committed fixture is frozen and can only certify its own recording. **Safety:** the resolver's invariant (§4.2, behaviour 3) leaves an already-populated candidate alone, so a future projection is harmless even if nobody notices — correctness does not wait on detection |
| Pre-existing, out of scope: a **list-route** failure silently skips the capacity gate | `spec_check_ready.rs:230-238` swallows the `Err` (`if let (…, Ok(tasks))`), so a list outage means "no capacity check". Not changed here; flagged as an adjacent finding for a follow-up task — **the implementation PR body must name this defect so it is not lost**, and Quinn files it as its own task once the `2026-12-13T13:28:45Z` capture fires. Do not widen this PR to cover it |

---

## 10. Decisions (Quinn's tech-design approval, 2026-12-13T00:19:31Z, comment `f4e74bf8`)

1. **Failure policy** (§4.3): **count the candidate and warn**, with the warning on the gate's own
   warning surface and **off** the byte-identical failure string (§4.4). Resolved.
2. **Fixture hygiene** (§6): **commit the redacted fixture**, de-identified — synthetic uuids for
   `id`, placeholder names for `assignee`/`attentionOwners` with the array kept non-empty, shape
   preserved. Resolved.
3. **Scope of the resolver**: **candidates only** (`doing`, assigned, unblocked). Resolved.

Two bounded refinements, both folded into this document: the AC2.4 / §9 live-detection claim is
rewritten to name the **recorder** as the live detector and the **resolver's already-carried-stack
invariant** as the safety net (§7 AC2.4, §9); and the adjacent list-route-failure defect
(`spec_check_ready.rs:230-238`) stays out of scope but is named in the implementation PR body
(§9, last row).

No open question remains. The approval confirms this design carries **no merge hold** (AC3) and
does not approve the implementation, does not release the capacity gate, and does not change
`IMPLEMENTER_DOING_CAPACITY` (Tom's decision).

---

## 11. Out of scope

- **Teaching the tasks-api list route to project `attentionOwners`** — a `services/` change; must
  not merge before the AC1 after-window capture fires `2026-12-13T13:28:45Z`. Named as a
  follow-up task to be created after that capture.
- Changing `IMPLEMENTER_DOING_CAPACITY` (Tom's decision).
- Changing the semantics of `is_actionable_for` (position 0 governs; an empty stack means
  "actionable").
- The list-route-failure hole in `spec_check_ready.rs` (§9, last row) — adjacent finding, separate
  task.
- `104a9c20`'s implementation (feature-task runner `--summary` mode) — a different task, already
  designed and approved; it is waiting on Rowan's `doing` capacity, not on this fix.
