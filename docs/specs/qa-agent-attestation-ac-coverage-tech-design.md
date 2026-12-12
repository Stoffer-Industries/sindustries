---
status: draft
task_id: 307cb2d3-1319-43e5-8f3f-433b59af817b
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# QA-agent attestation AC coverage — Tech Design

**Task:** `307cb2d3-1319-43e5-8f3f-433b59af817b` — 💻 qa_agent approval attestation cannot detect an AC the delivery PR leaves undelivered (code task, `open`, high)
**Type:** code task (`code-task-workflow`; tech-design gate is mandatory, no product spec required)
**Branch:** `task-307cb2d3-qa-attestation-ac-coverage`
**Worktree:** `/Volumes/WD1/worktrees/rowan/task-307cb2d3-qa-attestation-ac-coverage`
**Repo:** `Stoffer-Industries/sindustries`
**Owner (all workstreams):** Rowan

## Product intent

A `qa_agent` approval is the token every downstream gate trusts: it is what "Ash verified this delivery" means to Tom, to the lobster, and to the Tasks UI. Today that token can be minted for a task whose acceptance criteria are only partly delivered, because the token's own checker is blind to exactly that case. The fix must make the token mean what the codebase already claims it means: *"an approval can only be minted for a delivery that covers every AC of the task."*

There is no product spec (code task). The intent above is taken from the task description and from the invariant the code states for itself at `agents/workflows/feature-task/src/ac_parsing.rs:713-719` — "the mechanical checks are deliberately a strict superset of Ash's `verify.ts` behaviour so the lobster's gate is at least as strict as the agent's was" — which today does not hold for AC coverage.

## The defect, stated precisely

Three surfaces decide the same question ("does this delivery cover every AC?") at three different scopes.

| Surface | Scope | Where |
|---|---|---|
| Lobster delivery gate | **Set** — every delivery PR | `agents/workflows/feature-task/src/verify_delivery.rs:698` builds `DeliveryPrEvidence` for each delivery PR, then `ac_parsing::task_acs_vs_delivery_pr_failures` (`ac_parsing.rs:508`) reports an AC that no delivery PR ticks with evidence |
| Approval write | **One PR** | `agents/workflows/feature-task/src/qa_evidence_attest.rs:185` `build_attestation` resolves a single PR, reads only its body + changed files, and calls `ac_parsing::mechanical_evidence_failures` (`ac_parsing.rs:730`) |
| Approval API | **None** | `services/tasks-api/src/routes/taskApprovals.ts:110-135` is the single choke point for every `qa_agent` write; `services/tasks-api/src/lib/qaEvidenceAttestation.ts:117-209` `evaluateQaAttestation` checks presence, shape, `failures.length > 0`, and TTL — and nothing else |
| Ash's reasoning | **One PR, checked lines only** | `agents/ash/src/verify.ts:70` `extractAcLines` matches `/^\s*-\s*\[[xX]\]\s*AC(\d+):\s*(.+)$/` — checked only, one PR body |

**Why the single-PR checker cannot see a missing AC.** `mechanical_evidence_failures` reads the PR's AC lines through `scoped_ac_entries` (`ac_parsing.rs:235`), which collects only *checked* AC lines (`ac_parsing.rs:263` — `cap[1].eq_ignore_ascii_case("x")`). An AC the PR leaves unticked is absent from the map, and the `None => continue` arm (`ac_parsing.rs:757-760`, commented "AC missing from PR — handled by `task_ac_vs_open_pr_failures`") skips it silently. `failures: []` is then indistinguishable from "every AC is covered".

**Live reproduction** (2026-12-09T21:14Z, task `6f49fd94`, PR #1178 head `687d08a9`):

- `feature-task mechanical-evidence-check --pr-url …/pull/1178` → `{"prNumber":1178,"headSha":"687d08a9…","acSectionDigest":"cf4745b2…","failures":[]}` — clean.
- `feature-task ac-check --task-description <live task description> --pr-body <live #1178 body>` → `["AC1 missing from delivery PRs", "AC2 missing from delivery PRs"]`.

#1178 ticks AC3/AC4/AC5 and leaves AC1 (the agent/telemetry endpoints must be served from Fly, not Vercel) and AC2 (the GymTrack SPA keeps working) unticked — i.e. the actual Vercel cutover is not claimed as delivered, yet the approval token for it can be minted clean.

**Why the approval write is the hole that matters.** The delivery gate is set-scoped and already refuses to expose `qa_agent` while coverage failures stand. But the *write* path is not: the API has no view of the delivery set, so a clean single-PR attestation is enough to write a `qa_agent` approval for a task whose set-scoped delivery is incomplete. For a multi-PR delivery (`6f49fd94` is explicitly slice 1 / slice 2 / slice 3) the token is minted on one PR alone, while the gate that produced it reasoned over all three.

## Service boundary and ownership

| Concern | Owner | Notes |
|---|---|---|
| Delivery-set resolution ("which PRs are this task's delivery?") | `agents/workflows/feature-task` (Rust crate) | New shared module. The set is derived from the task record's `[implementer-prs]`/`[rowan-prs]` comments — the same source `product_spec_parsing::implementer_pr_urls` / `latest_implementer_pr_urls` already read. |
| AC coverage verdict (which ACs are covered by the set?) | `agents/workflows/feature-task` — `ac_parsing::task_acs_vs_delivery_pr_failures` | Already exists and is already set-scoped. Reused verbatim; not reimplemented. |
| Mechanical evidence verdict (is a cited file in the diff?) | `agents/workflows/feature-task` — `ac_parsing::mechanical_evidence_failures` | Exists, single-PR. Re-keyed onto the delivery PR that actually claims each AC. |
| Attestation production (`mechanical-evidence-check`) | `agents/workflows/feature-task` — `qa_evidence_attest.rs` | Producer of the attestation the API consumes. Owns the set-scoped verdict. |
| Approval write + gate enforcement | `services/tasks-api` — `routes/taskApprovals.ts`, `lib/qaEvidenceAttestation.ts` | The choke point. Keeps "refuse when the attestation carries failures"; no new write path. |
| Ash's reasoning input | `agents/ash/src/verify.ts` + `agents/definitions/ash/HEARTBEAT.md` | Utility module in-repo; the agent definition is Edge-synced. |

**Why the producer owns the verdict and not the API.** The API cannot compute coverage: "which ACs does this PR tick" requires the PR body, and reading GitHub PR bodies from the approval route would put a network fetch and a GitHub credential in the write path of a service that is otherwise a database owner. The producer already reads PRs (via `cli_utils::pr_body` / `pr_gates::pr_changed_files`) and already returns a verdict the API trusts (`failures`). Making the producer's verdict set-scoped is the smallest change that fixes the property at the layer where the evidence already is. The API's contract is unchanged: *a non-empty `failures` list refuses the write*.

**Why the delivery set, and not the task description, is the source of truth.** The task description enumerates the ACs; the delivery set says which of them were delivered, and where. Both are already in the repo's model. The set is resolved on demand from the task record on every read — no new persisted metadata, no second copy of the delivery to drift.

## Ownership boundary check

- **Natural source of truth:** API-owned contract/resource — the task record and its delivery comments, read by an in-repo producer. The set is *derived*, never stored.
- **Durable vs interim:** the durable shape (one resolver shared by the delivery gate, the attestation producer, and the CLI) is roughly as easy to build as an interim shim (compute coverage inside `build_attestation` alone), and the shim is the thing that caused this defect: two surfaces, two scopes, no shared resolver. So this task builds the durable shape — extract the resolver and have `verify_delivery` consume it, so the gate and the token cannot drift apart again.
- **No duplicated metadata:** this task adds **no** new persisted field, column, table, or comment tag. The approval row's three pins (`verifiedPrNumber`, `verifiedPrHeadSha`, `verifiedAcSectionDigest`) keep their current meaning (the attested PR) — see Open question Q1 for the set-pinning hardening that is deliberately *not* smuggled in here.

## Implementation plan

### WS1 — One delivery-set resolver, shared by gate and token (foundation)

**New:** `agents/workflows/feature-task/src/delivery_set.rs`

```rust
pub(crate) struct DeliverySet {
    /// The delivery PRs that carry AC evidence, in the order used today.
    pub(crate) prs: Vec<ac_parsing::DeliveryPrEvidence>,
    /// Fail-closed read/inspect failures encountered while collecting the set.
    pub(crate) failures: Vec<String>,
    /// The "currently gating" PR set (latest `[implementer-prs]` comment).
    pub(crate) latest: Vec<String>,
}

pub(crate) fn collect_delivery_set(task: &Task) -> DeliverySet
```

Rules lifted **verbatim** from `verify_delivery.rs` (~lines 600-730) so the two surfaces cannot diverge:

- URL set = `latest_implementer_pr_urls(task)` (the currently gating set) ∪ `implementer_pr_urls(task)` (the historical union),
- a *historical* PR contributes evidence **only if it merged**; the latest set contributes even when unmerged (it is the gating PR),
- `docs-only`-labelled PRs are skipped (they carry no AC evidence),
- the PR body and changed-file list are read; a read failure is a **failure** (fail closed), not a silent skip.

**Changed:** `agents/workflows/feature-task/src/verify_delivery.rs` — replace the inline collection loop with a call to `collect_delivery_set`, so the gate and the token read the same set through the same code.

### WS2 — The attestation covers the whole delivery set (AC1, AC3)

**Changed:** `agents/workflows/feature-task/src/qa_evidence_attest.rs`

- `build_attestation(task, pr_url)` keeps its **primary-PR pins** exactly as they are today (`prNumber`, `headSha`, `acSectionDigest` of the attested PR) — the API persists them, and the revocation/drift path (`qa_evidence_drift.rs`, `spec_check_ready.rs`) compares against them. Changing their meaning would silently break that path.
- The attestation additionally computes the **set-scoped verdict**:
  1. `collect_delivery_set(task)` → the set (the primary PR's body/files are reused from the set when present, so no double `gh` read),
  2. `task_acs_vs_delivery_pr_failures(task_id, task_acs, set.prs)` → **coverage failures**: an AC that no delivery PR ticks with evidence, an AC whose text was altered, or an AC ticked without evidence. This is the AC1/AC3 fix, and it reuses the function the delivery gate already uses,
  3. `mechanical_evidence_failures` re-keyed per AC: for each task AC, the winning delivery PR is resolved with the existing `winning_ac_evidence_sources` (`ac_parsing.rs:584`) and the mechanical file-existence check runs against **that** PR's body + changed files, instead of against the marker PR alone. The `None => continue` blind arm disappears for set coverage because coverage failures are now reported separately.
- The verdict is returned in the attestation's existing `failures` array — no new field, no new protocol. `evaluateQaAttestation` already refuses a write when `failures` is non-empty, so **AC1's refusal needs no API protocol change**.
- `resolve_pr_url` today refuses to guess when the latest `[implementer-prs]` comment names several PRs ("Refusing to guess which one to attest"). With a set, that refusal must not block the exact case AC3 targets (a multi-PR delivery). Resolution: the *primary* pin is the single PR the caller passes explicitly (`--pr-url`); when it is not passed and the latest comment names several PRs, the primary becomes the **first** PR of the latest set in comment order (deterministic, documented) and the full set is still attested. The explicit `--pr-url` path — the one every current caller uses — is unchanged.

**Changed:** `services/tasks-api/src/lib/qaEvidenceAttestation.ts` — the refusal message currently reads "The live mechanical AC-evidence check reported failures; this PR cannot receive a qa_agent approval yet." The verdict is now scope-wider than one PR, so the message is reworded to name the scope ("the live AC-evidence check (mechanical evidence + delivery-set coverage)"). No behavioural change to the checks themselves.

### WS3 — The approval write refuses an under-covered delivery (AC1, AC5)

**Changed:** `services/tasks-api/test/taskApprovals.test.ts` — new cases:

- a `qa_agent` approval whose attestation carries a coverage failure (`"AC2 missing from delivery PRs — include the AC with evidence in one of the implementation PRs."`) is refused with **409 `QA_EVIDENCE_GATE_BLOCKED`** and **no approval row is written** (the suite already asserts the "no row persisted" property for the existing failure path — the new case asserts the same for a coverage failure),
- a `qa_agent` approval whose attestation carries an empty `failures` array is still written (no regression).

No new route, no new field, no schema change.

### WS4 — `ac-check` and `mechanical-evidence-check` agree on coverage (AC2)

**Changed:** `agents/workflows/feature-task/src/ac_check.rs` and `agents/workflows/feature-task/src/main.rs`

- `ac-check` today takes one PR (`--pr-url`, `--pr-body`, `--pr-files`) and therefore cannot see a set. Add a **delivery-manifest** input: a JSON document listing each delivery PR's `url`, `body` path, and `files` path. `ac-check --task-description <f> --delivery-manifest <f>` runs `task_acs_vs_delivery_pr_failures` over the whole set and reports the same coverage failures as the token path.
- New tiny CLI `feature-task delivery-set-manifest --task-id <id>` writes that manifest to stdout (it is the offline output of `collect_delivery_set`). It keeps `ac-check` offline and deterministic while giving it the set.
- **Parity is by construction:** both surfaces call the same `task_acs_vs_delivery_pr_failures` over the same `DeliveryPrEvidence` shape; the parity test asserts that the two commands name the same AC set for the same fixture, so they cannot report different verdicts.

### WS5 — Ash reasons over the task's AC set, not one PR's checked lines (AC4)

**Changed:** `agents/ash/src/verify.ts`

- keep `extractAcLines` (still used for the PR-side walk) and add:
  - `extractTaskAcSet(taskDescription)` → every AC in the **task description**, checked or unchecked, parsed with the lobster's shape (`^\s*-\s*\[[ xX]\]\s*AC(\d+):\s*(.+)$`) and stripped of trailing evidence annotations — this is the enumeration the task's AC set needs, and it does not depend on any PR body,
  - `enumerateAcCoverage(taskDescription, deliverySummaries)` → one row per task AC: `{ ac, description, coveredBy: prNumber | null, evidence }`, where `coveredBy` is the delivery PR that ticks that AC. An AC covered by a **different** delivery PR is still enumerated and still named; an AC no delivery PR covers is enumerated with `coveredBy: null`.
- **Changed:** `agents/definitions/ash/HEARTBEAT.md` (the action boundary for the QA unit) — the instruction moves from "use `extractAcLines` … reason over every bare AC" to "enumerate the task's AC set from the task description and reason over **every AC in it**, including ACs covered by a delivery PR other than the one under review; name an AC that no delivery PR covers as blocked". This is an in-repo agent definition, synced to Ash's workspace by `scripts/ops/sync-agent-definitions.sh` — no hand edit outside the repo.
- `agents/ash/test/verify.test.ts` — new cases for AC4 (below).

## Data model / API contract changes

- **No Prisma schema change.** No new column, table, or task field.
- **No new Tasks API route and no change to the attestation JSON shape.** The attestation keeps `prNumber`, `headSha`, `acSectionDigest`, `failures`, `verifiedAt`; the *meaning* of `failures` widens from "this PR's evidence" to "this delivery set's coverage + evidence". The API's consumption of it is unchanged (`failures.length > 0` → refuse).
- **No new comment tag.** `[tech-design]` is the only task comment this design introduces.

## Workflow, cron, and skill changes

- `agents/definitions/ash/HEARTBEAT.md` — QA-unit action boundary reworded (WS5). Edge-synced; Ash's workspace copy is regenerated, not hand-edited.
- No cron change. The capture/lobster crons are untouched.
- No new skill. The producer's CLI keeps its existing names; `delivery-set-manifest` is a new **subcommand** of the existing `feature-task` binary, not a new skill.

## `.openclaw` boundary notes

- Nothing in this design requires a change outside the repo. Ash's identity, heartbeat wiring, and credentials live in `~/.openclaw/workspace/agents/ash/` and are **not** edited here; the in-repo definition change reaches her workspace through the existing sync path.
- No `.openclaw` config (`tasks-api/required-approvals.yaml` or similar) changes: the approval *types* and owners are unchanged.

## Test plan — AC verification matrix

No AC in this task is a user-visible or app-flow behaviour: every AC is about a gate's internal verdict. E2E/browser coverage is therefore disproportionate here — the surface under test is a JSON verdict and a 409 response, not a rendered flow. The fallback layers are the Rust `feature-task` crate's unit + integration tests and the Vitest suites in `services/tasks-api` and `agents/ash`, which is where these verdicts already live. Recorded here before implementation starts, per the tech-design convention.

| AC | Verdict under test | Layer | Test |
|---|---|---|---|
| AC1 | A `qa_agent` write is refused when the attested delivery does not cover every AC | Vitest (`services/tasks-api/test/taskApprovals.test.ts`) | attestation with a coverage failure → 409 `QA_EVIDENCE_GATE_BLOCKED`, no `TaskApproval` row written; empty-failures attestation → still written (no regression) |
| AC1 | The producer reports the uncovered AC | Rust (`qa_evidence_attest.rs` tests) | 2-PR fixture task where the attested PR ticks only AC1 → attestation `failures` names AC2 as missing from the delivery set |
| AC2 | The two commands agree on coverage | Rust (`ac_check.rs` + `qa_evidence_attest.rs` tests, same fixture) | `ac-check --delivery-manifest` and `mechanical-evidence-check` over the same fixture name the same AC set in the same order |
| AC3 | The attestation spans the delivery set, not one PR | Rust (`qa_evidence_attest.rs` tests) | AC ticked **only** in the second delivery PR → **not** reported as missing; the attestation's coverage verdict spans both PRs |
| AC3 | The delivery gate and the token read one set | Rust (`delivery_set.rs` + `verify_delivery.rs` tests) | the resolver's PR list equals the gate's PR list for the same task fixture (same source of truth, one implementation) |
| AC4 | Ash's AC set is the task's, enumerated across the set | Vitest (`agents/ash/test/verify.test.ts`) | `enumerateAcCoverage` returns every task AC; an AC covered by the second PR is present with `coveredBy: 2`; an AC covered by no PR is present with `coveredBy: null` |
| AC5 | Regression: a subset delivery produces a non-empty failure list and a refused write | Rust + Vitest | the subset fixture from AC1/AC2 is asserted end-to-end: producer → non-empty failures → API refuses with `QA_EVIDENCE_GATE_BLOCKED` |
| Regression | The token is not broken for a single-PR, fully-covered task | Rust + Vitest | existing fixtures still attest clean and still approve |

Test commands (as they exist today, to be confirmed at implementation time): `cargo test` in `agents/workflows/feature-task`; `npx vitest run` in `services/tasks-api` and `agents/ash`.

## Open questions and risks

- **Q1 (deliberately out of scope) — should the approval row pin the whole delivery set?** The current pins (`verifiedPrNumber`, `verifiedPrHeadSha`, `verifiedAcSectionDigest`) identify the *attested PR*. A delivery PR added or edited between minting and approval (bounded by the 15-minute attestation TTL) is not detected today. Pinning every PR in the set would close it, but it needs a Prisma migration plus drift-path changes — a separate hardening, not something to smuggle into a coverage fix. Defence in depth in the meantime: the `verify_delivery` gate stays set-scoped, so an under-covered delivery still cannot reach `acceptance` even if a token slipped through. **Owner: Quinn** — worth a follow-up task if he wants the token to be independently sound.
- **Q2 — docs-only PRs.** The resolver must keep skipping `docs-only`-labelled PRs, and a task whose only delivery PR is docs-only must still fail closed ("No usable delivery PR evidence…"), exactly as the gate does today.
- **Q3 — historical PRs.** The "historical PRs contribute only if merged" rule is load-bearing (superseded branches must not block delivery). It is carried over unchanged; the new resolver must not relax it.
- **Q4 — primary-PR selection.** With the "latest comment names several PRs" refusal removed (WS2), the primary becomes the first PR of the latest set in comment order. Every current caller passes `--pr-url` explicitly, so this only affects new callers — but it is a behaviour change worth Quinn's eye.
- **Q5 — Ash's definition change.** `agents/definitions/ash/HEARTBEAT.md` is in-repo and Edge-synced. Confirm the sync path covers it so Ash's live workspace picks the change up without a hand edit.
- **R1 — API trust model.** The API trusts the producer's `failures` list (as it does today). Widening the producer's scope widens what the API trusts; the mitigating facts are that the producer is in-repo, the verdict is computed from the task's own record plus GitHub PR bodies, and the TTL bounds the mint→approve window.
- **R2 — `gh` reads.** The resolver reads bodies and changed-file lists for every delivery PR. A multi-PR task costs more `gh` calls than a single-PR task. The resolver must reuse already-read bodies where possible and fail closed (not silently) when a read fails.

## Out of scope

- The `qa_agent` approval row's persisted pins (see Q1) — no schema change in this task.
- Per-PR pinning of the delivery set on the attestation payload.
- Changing the approval *types* or their owners.
- The `accepted` (Tom) gate and the `spec` / `tech_design` gates — they do not consume an attestation.
- Ash's verdict semantics beyond the AC *set* she reasons over (e.g. how she names a blocked AC is unchanged).
