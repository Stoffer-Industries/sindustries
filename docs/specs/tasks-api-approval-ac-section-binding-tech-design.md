---
status: approved
task_id: 7ef87027-1366-4df1-bd7d-7ca8900e1337
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Tech design — bind `tech_design` approvals to the acceptance-criteria section they certified

> **Status:** approved — Quinn's `tech_design` approval, 2026-12-21. Implementation in PR #1354.
> **Task:** `7ef87027-1366-4df1-bd7d-7ca8900e1337` — "💻 tasks-api: bind tech_design approvals to the AC section they certified (digest, not checksum)" (`taskType: code`, priority `high`, assignee Rowan, `open`).
> **Surface:** `services/tasks-api` (Node/TypeScript, Express + Prisma/Postgres). **Not** the Rust workflow crate — see §4.
> **Sibling (do not duplicate):** task `307cb2d3` owns the `qa_agent` *attestation* gap (AC coverage of a delivery). Same family, different approval type.

---

## 1. Coordinates

| Thing | Value |
| --- | --- |
| Repo | `Stoffer-Industries/sindustries` |
| Task | `7ef87027-1366-4df1-bd7d-7ca8900e1337` |
| Branch | `task-7ef87027-ac-binding-rowan` (see note) |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-7ef87027-ac-binding-rowan` |
| Base | `origin/main` @ `167af9e0` |
| Design doc | `docs/specs/tasks-api-approval-ac-section-binding-tech-design.md` (this file) |
| Related design | `docs/specs/tom-approve-tech-design-qa-gates-tech-design.md` (Tom as an override approver for `tech_design` / `qa_agent`) |
| Primary surface | `services/tasks-api/src/routes/taskApprovals.ts`, `services/tasks-api/src/routes/tasks.ts` |
| Tests | `services/tasks-api/test/taskApprovals.test.ts`, `services/tasks-api/test/read-endpoints.test.ts`, new `services/tasks-api/test/acBinding.test.ts` |

> **Line-number note.** Every `file:line` reference below was re-verified against `origin/main` @ `167af9e0` on 2026-12-22; `tasks.ts` moved since the first draft (the spec-revocation block is now at `:1123-1136`), so the numbers here are the ones to read at.

> **Branch-name note.** The convention is `task-<id>-<slug>`, but `task-7ef87027-approval-ac-binding` is already held by Quinn's worktree (`/Volumes/WD1/worktrees/quinn/task-7ef87027-approval-ac-binding`, local-only and never pushed; its head `9c7b1a6b` is now an ancestor of `origin/main`). This branch adds the `-rowan` suffix so the two agents never write to the same ref. Say the word and I will re-cut it on the canonical name once Quinn's placeholder is released.

---

## 2. Product intent (quoted from the task)

> A `tech_design` approval row records WHICH SPEC IT CERTIFIED nowhere, and the acceptance-criteria relock path revokes only `type: 'spec'` — so an approval whose ACs have changed stays green and nothing downstream can tell a stale approval from a live one. This task binds every approval to the acceptance-criteria section it certified and makes the relock path revoke every approval type whose binding no longer matches.

The measured evidence in the task body (2026-12-16, against production) is the reason this is not a theoretical fix:

- **36 APPROVED approval rows; `verifiedAcSectionDigest` populated on 0 of 36.** The column exists. Nothing writes it except the `qa_agent` lane.
- **34 of the tasks carry a `specChecksum`, but only 26 distinct values.** The duplicate is the empty-list hash `517f06ae561c3af7bc417fe553f68875b52aea856641fcc85cf6ccb5d6c4df05` = `sha256('{"acceptanceCriteria":[]}')`, shared by nine unrelated live tasks (`eead5089`, `437930ac`, `2d0911f2`, `e1fb80f5`, `1d2143a2`, `9fe43d8f`, `5a4aa3a2`, `6e0bd691`, `d1bfb40b`).
- **Two live instances:** `0d017d05` (granted 2026-12-13T00:19:31Z, relocked 2026-12-15T17:04:34Z) read `approved` for ~24 h after its ACs changed; `a610bbf9` (granted 11:21:16Z, relocked 16:58:23Z) is still `approved`. In both, only the `spec` row was revoked — `tech_design`, `qa_agent` and `accepted` rode through untouched.

**The rule this design follows: bind on a digest of the acceptance-criteria section, never on `specChecksum`.** `specChecksum` is a *lock* that the server deliberately relocks, and for a task with no parseable ACs it is a constant shared by nine tasks — it is not an identity.

---

## 3. Current state — six findings, with file:line

**F1 — The column exists and the mapper already carries it.**
`TaskApproval.verifiedAcSectionDigest String?` (`services/tasks-api/prisma/schema.prisma:238`), exposed by `mapTaskApproval` (`services/tasks-api/src/routes/tasks/_mapper.ts:33`). No schema change and no migration are needed for this task. The migration that added it (`20261022140000_add_qa_approval_evidence_pins/migration.sql`) also documents the column's original intent: it pins *evidence*.

**F2 — Only the `qa_agent` lane writes it.**
`services/tasks-api/src/routes/taskApprovals.ts:113` declares the pin triple, `:161` populates `verifiedAcSectionDigest: verdict.acSectionDigest`, `:219` re-writes or clears it on a re-approval; the human-override fulfilment route does the same at `services/tasks-api/src/routes/qaAgentOverrides.ts:293`. No other lane writes it — hence 0 of 36.

**F3 — The `qa_agent` digest is over the PR body, not over the task's ACs.**
`agents/workflows/feature-task/src/qa_evidence_attest.rs:91` computes it as SHA-256 over the *normalised AC-evidence section of the PR body* (`crate::ac_parsing::extract_ac_section(body)`), pinned deliberately against the `39667e62` incident (a PR *body* edit that did not move the head SHA). The live pin on `a610bbf9` is `bb0c7ff9…`. The drift pass compares that pin against the live PR body (`agents/workflows/feature-task/src/qa_evidence_drift.rs:161,169,196`).

> **This is the single most important fact in this design.** The column already carries one family of meaning — *PR-body AC-evidence section*. A second family must not be mixed into it silently, or the comparison at relock time will mismatch every `qa_agent` grant in the fleet and mass-revoke them.

**F4 — The relock path revokes exactly one type.**
`services/tasks-api/src/routes/tasks.ts:925-926` computes `specApprovalRevocationRequired` from `descriptionHasSpecDrift`, and `:1123-1136` revokes only the row `taskId_type: { taskId, type: 'spec' }` with the comment `Approval spec revoked by Tasks API after acceptance criteria changed.` The existing regression test for that behaviour lives at `services/tasks-api/test/read-endpoints.test.ts:679`.

**F5 — The drift trigger is gated on the task having a `specChecksum`.**
`services/tasks-api/src/routes/tasks/_spec.ts:37-39`: `if (!task.specChecksum) return false;`. Two of the 36 tasks carry no checksum, and for those the relock path can never fire, however their ACs change.

**F6 — The AC list is checkbox-independent, which is what makes this safe.**
`services/tasks-api/src/routes/tasks/_validation.ts:142-156` (`acceptanceCriteriaText`) captures only the text after `- [ ]` / `- [x]` and drops the retired `**Approved by Tom**` marker. So flipping a checkbox — which is what the lobster's `specDriftUncheckApplied` path does, and what the whole `e2aba106` marker-inertness work depends on — **does not change the AC list**. Any binding built on that list is therefore immune to the check-ticking churn, and only fires when the AC *text* actually changes.

---

## 4. Ownership boundary

| Concern | Owner | Why |
| --- | --- | --- |
| Approval rows, the `verifiedAcSectionDigest` column, the grant route, the relock path | **`services/tasks-api`** | It is the only component that can atomically compare a stored binding against the task's current AC section. The relock already happens inside its transaction; adding a second write there keeps approval state and task state consistent. |
| The `qa_agent` PR-body attestation and its drift pass | **`agents/workflows/feature-task` (Rust)** | It mints the attestation from the PR body and already re-checks it against the live PR. **This design does not touch it** (see §6, Slice 4). |
| Task description edits, AC text changes | **Tom / Quinn / the Tasks app** | They are the reason the invalidation fires. The server reacts; it never initiates an AC edit. |
| The design document and its AC matrix | **the implementation branch** (`docs/specs/…`) | The blob URL is what Quinn approves; the *binding* the row records is the AC text in force at approval time (§5, D1). |

**Durable vs. shim.** Nothing here is a shim: the column already exists, the write path already exists for one lane, and the invalidation path already exists for one type. This task generalises both to the remaining lanes without a new table, a new column, or a new route.

**`.openclaw` boundary.** Nothing outside this repo is touched. The Tasks API is a deployed Fly app (`sindustries-platform`); no workspace, agent, or scheduler configuration changes.

---

## 5. The binding model

### D1 — A `tech_design` row binds to the **task description's acceptance-criteria section**

The digest is computed over `acceptanceCriteriaText(task.description)` — the AC text list, checkbox-independent (F6) — not over `specChecksum` and not over the design document.

**Why:** the relock path runs inside the Tasks API, inside a database transaction, and it holds exactly two things: the old description and the new one. A digest over the design doc (a file on a branch) or over the PR body (a GitHub fetch) **cannot be recomputed there** — computing it would mean a network round-trip inside the write path, and the value would depend on a third-party system being reachable at that instant. The task's AC list is the only "acceptance-criteria section" the API can recompute deterministically at the moment of drift, and it is the thing the approval actually certified: the design's AC-verification matrix maps *those* ACs, so approving the design certifies that AC text.

### D2 — The digest is domain-separated: `taskac:v1:<sha256hex>`, and **null** when the task has no parseable ACs

- `taskac:v1:` prefix names the family. A bare hex value is the `qa_agent` PR-body family (F3). With a prefix, the relock path can tell the families apart from the stored value alone, and can never compare a PR-body digest against a task-AC digest.
- The payload is `sha256("taskac:v1\n" + JSON.stringify(criteria))`.
- **Empty AC list → `null` (no binding at all).** This is AC3: the empty-list hash must never be a shared identity, and it must never appear as a binding on the nine live tasks that carry `517f06ae…` as their `specChecksum`.

**Rejected — bare hex keyed by approval type.** It leaves the column's meaning type-dependent: a future writer on a lane that is not in the type table would silently create a cross-family comparison that always mismatches, and the failure mode is mass revocation rather than a loud error. The prefix makes the value self-describing, and the prefix check is one `startsWith`.

**Rejected — reuse `specChecksum`.** Forbidden by AC1, and it is the constant that collapses nine tasks into one identity.

**Rejected — a new column** (e.g. `verifiedTaskAcDigest`). A second column would have to be added to the schema, the mapper, the Rust `TaskApproval` struct, and every reader; the prefix gets the same separation for free, and the task explicitly says *do not invent a new field*.

### D3 — The digest is written **server-side at the single grant choke point**, never client-supplied

`services/tasks-api/src/routes/taskApprovals.ts` `POST /tasks/:id/approvals` is the only route through which a `tech_design` row is written (Quinn is the only actor who may grant it — `services/tasks-api/src/middleware/approvalAuth.ts`, `ACTOR_PERMISSIONS`). Inside the existing transaction the route already reads the task; it selects `description` and computes `acSectionDigestForDescription(description)` for `type === 'tech_design'`, and writes it on create and on re-approval, mirroring the `qa_agent` lane's spread pattern (`taskApprovals.ts:113,161,219`) including the null-clear for the other types.

**Why server-side:** a client-supplied digest would be forgeable — the caller would be asserting "the AC section I certified is X" with no check that X is the task's AC section. The server computes it from the task it is approving against, exactly like the `owner` field is server-derived. This is *stronger* than the `qa_agent` pattern, where the digest arrives inside a client attestation that the API only shape-checks; the tech_design lane needs no attestation at all.

### D4 — The relock invalidation rule

Trigger: the task's **AC-section digest changed** between `existing.description` and `nextDescription`.

> This trigger is computed from the two descriptions directly and is **not** gated on `task.specChecksum` being non-null — that closes F5, where two tasks could change their ACs with no revocation at all.

For each **approved** approval row on the task:

| Row family | Stored digest | Action on an AC-text change |
| --- | --- | --- |
| `tech_design` | `taskac:v1:…` ≠ new digest | **Revoke** — the row certified the previous AC text. This is the AC1/AC2 case. |
| `tech_design` | `null` (pre-change row, or a task with no parseable ACs) | **Leave alone** — there is no binding to compare, and AC3 forbids inventing one from an empty list. |
| `qa_agent` | bare hex (PR-body family) | **Revoke** — the grant attested a PR whose AC-evidence section corresponded to the *old* task ACs. Its own digest cannot be compared here (different family, and the PR body is not reachable from the API), but the task's AC text change is sufficient to say the attestation is out of date. |
| `accepted` | `null` today | **Revoke** — Tom's sign-off certified the delivery of the old AC text. |
| `spec` | `null` today | **Revoke** — unchanged behaviour; the existing specChecksum-driven revocation stays exactly as it is (see §6, Slice 3). |

Pending rows are never touched: a pending row has certified nothing.

**The unifying statement:** *an approval certifies something about the acceptance criteria. When the acceptance criteria text changes, every approval that certified the old text is stale.* The per-row digest is the mechanism that makes this checkable row by row (AC1/AC2), and the audit reason recorded on the comment.

### D5 — "Marked stale" is expressed as a **revoke**, not as a new state

`ApprovalState` has exactly three values — `pending`, `approved`, `revoked` (`services/tasks-api/prisma/schema.prisma`). Adding a `stale` state would be a schema migration plus an enum-handling change in the lobster, the board, the Rust workflow's `TaskApproval` model and every reader of `state`. A revoke keeps the existing vocabulary and the existing audit shape (`Approval <type> revoked by Tasks API after acceptance criteria changed.`), and a revoke is already recoverable — the owner re-approves, and D3 re-computes the binding at that moment.

### D6 — The existing `spec` revocation path is not rewritten

The relock block currently does a `findUnique` on `{ taskId, type: 'spec' }` and the existing test asserts that exact call shape (`read-endpoints.test.ts:679`). Rather than rewriting it into a `findMany` and churning a green test, the new invalidation pass is **additive**: the `spec` branch is left byte-for-byte intact, and a separate pass handles `tech_design`, `qa_agent` and `accepted`. Both run inside the same transaction, so a single PATCH either revokes everything that went stale or nothing.

---

## 6. Implementation plan — four slices

### Slice 1 — Server: the binding helper (pure, no behaviour change)

New module `services/tasks-api/src/routes/tasks/_acBinding.ts`:

- `acSectionDigestForDescription(description): string | null` — `acceptanceCriteriaText(description)`; `null` when the list is empty; otherwise `taskac:v1:` + SHA-256 of `"taskac:v1\n" + JSON.stringify(criteria)`.
- `isTaskAcDigest(value): boolean` — `typeof value === 'string' && value.startsWith('taskac:v1:')`.

New test `services/tasks-api/test/acBinding.test.ts`:
- empty description → `null`; description with no `- [ ]` / `- [x]` lines → `null`;
- the produced digest is **never** equal to `517f06ae561c3af7bc417fe553f68875b52aea856641fcc85cf6ccb5d6c4df05` (AC3, asserted as a literal, not as a computed expectation);
- stable for identical input; changes when one AC character changes;
- **unchanged by a `- [ ]` → `- [x]` flip** (F6 — the safety property for the whole design);
- unchanged by the retired `**Approved by Tom**` marker toggling;
- `isTaskAcDigest` is false for the bare-hex `qa_agent` family.

### Slice 2 — Server: write the binding on the `tech_design` lane

`services/tasks-api/src/routes/taskApprovals.ts`:
- in the `POST /tasks/:id/approvals` transaction, select `description` on the task;
- for `type === 'tech_design'`, compute `verifiedAcSectionDigest = acSectionDigestForDescription(task.description)` and write it on `create` and on `update` (re-approval refreshes it);
- for the other types, keep the existing behaviour: the QA lane's pins are written, and the `tech_design` digest is cleared to `null` (mirroring the `qa_agent` pin clearing at `:219`).

Test additions in `services/tasks-api/test/taskApprovals.test.ts`:
- a `tech_design` grant as Quinn persists a `taskac:v1:` digest equal to the digest of the task's current AC list;
- a re-approval recomputes and rewrites the digest after the AC text changed;
- a grant on a task with no parseable ACs persists `null` (AC3);
- the request body cannot influence the digest (the client cannot supply it).

### Slice 3 — Server: the relock invalidation pass

`services/tasks-api/src/routes/tasks.ts`:
- compute `prevAcDigest = acSectionDigestForDescription(existing.description)` and `nextAcDigest = acSectionDigestForDescription(nextDescription ?? '')`; the invalidation is required when they differ;
- inside the existing transaction, **after** the untouched `spec` branch, add a pass over the task's approval rows that revokes every approved `tech_design` / `qa_agent` / `accepted` row that is stale under D4, writing one audit comment per revoked row naming the type and the reason;
- leave pending rows alone;
- do not touch the `spec` row's existing revocation (D6).

Test additions in `services/tasks-api/test/read-endpoints.test.ts` (the file that already hosts the spec-revocation regression):
- a `tech_design` row whose stored digest is stale is revoked, with an audit comment;
- a `qa_agent` row and an `accepted` row are revoked on the same PATCH;
- a task whose description has **no parseable ACs** is **not** spuriously revoked (AC3);
- a PATCH that changes the description but not the AC text revokes nothing (marker-only edit and checkbox flip).

### Slice 4 — Docs, and the explicit decision not to touch the Rust crate

- `docs/systems/tasks.md` — document the binding model: the two digest families and how to tell them apart, the relock invalidation rule, and the re-approval consequence (§9).
- **No Rust change.** `agents/workflows/feature-task/src/qa_evidence_drift.rs:161` reads pins only off the `qa_agent` row (`approval_type == "qa_agent"`), so a `tech_design` row that now carries a `taskac:v1:` digest cannot be mistaken for a QA pin. `agents/workflows/feature-task/src/qa_evidence_attest.rs` mints the PR-body family and is untouched. `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py` parses `[tech-design]` markers from comments and reads approval *type and state* only to decide the gate — it never reads a digest field — so it is untouched. **This is a deliberate non-change:** the live QA gate is the one thing in this area that must not move.

---

## 7. API and data contract

| Surface | Before | After |
| --- | --- | --- |
| `POST /tasks/:id/approvals`, `type: 'tech_design'` | request body `{ type, note? }`; response `data.verifiedAcSectionDigest === null` | **request body unchanged** (the digest is server-derived); response `data.verifiedAcSectionDigest === "taskac:v1:<sha256hex>"` |
| `POST /tasks/:id/approvals`, `type: 'qa_agent'` | attestation-minted PR-body digest | **unchanged** (bare hex, `qa_agent` family) |
| `PATCH /tasks/:id` with an AC-text change | revokes the `spec` row only | revokes the `spec` row **and** every stale `tech_design` / `qa_agent` / `accepted` row; response body unchanged |
| `GET /tasks/:id`, `GET /tasks/:id/approvals` | `verifiedAcSectionDigest` exposed (`_mapper.ts:33`) | **unchanged** |
| Prisma schema | `TaskApproval.verifiedAcSectionDigest String?` | **unchanged — no migration** |

**Backfill: none.** 0 of 36 rows carry a digest today, and the rows that do are `qa_agent` bare-hex values that stay exactly as they are. Rows written before Slice 2 land carry no task-AC digest and are therefore unbound — which is why D4's rule for a null-digest `tech_design` row is *leave alone*, and why the first full pass over live tasks will not retro-revoke anything.

---

## 8. Verification matrix

| AC | What must be true | Test layer | Where |
| --- | --- | --- | --- |
| **AC1** | Every `tech_design` row carries a populated `verifiedAcSectionDigest` naming the AC section it certified, using the QA lane's field and write pattern; the comparison is never on `specChecksum` | unit + route integration | `test/acBinding.test.ts` (digest is over the AC list, not `specChecksum`; empty → null) + `test/taskApprovals.test.ts` (a Quinn grant persists `taskac:v1:…`; the client cannot supply it) |
| **AC2** | The relock path revokes/marks stale **every** approval type whose binding no longer matches the task's current AC section (today: only `spec`) | route integration | `test/read-endpoints.test.ts` — a stale `tech_design` row, a `qa_agent` row and an `accepted` row are all revoked on the same PATCH, each with an audit comment |
| **AC3** | A task whose ACs do not parse has **no** binding; the empty-list hash `517f06ae…` is never treated as a spec identity | unit + route integration | `test/acBinding.test.ts` — empty → `null`, and the literal `517f06ae…` is asserted never to be produced; `test/read-endpoints.test.ts` — a task with no parseable ACs is not spuriously revoked |
| **AC4** | A regression test proves the relock revokes a `tech_design` approval whose AC section changed, **and it FAILS against the current code**; the same test asserts a task with no parseable ACs is not spuriously revoked | route integration, written before the fix | `test/read-endpoints.test.ts` — written and run against `main` first; the failing run (test name + assertion message) is captured in the PR body as the defect proof, then the same test is re-run green after Slice 3 |

**Why no E2E here.** None of the four ACs is a user-visible app flow; they are API-state transitions with no UI surface. The correct layer is the route-level integration test against the mocked Prisma client, which is where the existing spec-revocation regression already lives (`read-endpoints.test.ts:679`). E2E would add a browser and a deploy to observe a boolean.

---

## 9. Rollout, and the consequence I want on the record

**Sequencing.** Slice 1 + Slice 2 first (write-side only: rows start carrying a digest; nothing reads it yet — a digest on a row that nothing compares is harmless). Slice 3 second (read-side: the invalidation starts firing). Slice 4 with the merge.

**The consequence, stated plainly.** From Slice 3 onward, **editing the text of an acceptance criterion revokes the task's `tech_design`, `qa_agent` and `accepted` approvals** — not just its `spec` row. That is the point of the task ("nothing downstream can tell a stale approval from a live one"), but it is a real behaviour change to a live gate, and it means:

- an AC edit sends the task back for design re-approval and QA re-attestation. That is the intended cost of a real AC change; a cosmetic edit (checkbox, marker, prose outside the AC lines) does not fire it, because the binding is built on the AC *text* list (F6).
- the deliberate-revision escape hatch (`resyncSpecChecksum`, Tom/Quinn only) also changes the AC text, so it revokes too. That is correct — the design certified the old text — but it means "revise the ACs and relock" now implies "re-approve the design".
- **Rollback** is the revert of the Slice 3 commit. The write-side (Slice 2) can stay: a populated digest on a row that nothing reads is inert, and it keeps the audit trail complete for whoever re-enables the invalidation.

**Verification before production.** The tasks-api test suite (`services/tasks-api/test/`) plus the new `acBinding.test.ts`; then a staging deploy of the Fly app; then production. No migration, so no schema step.

**Blast radius check.** 36 approved rows exist today; none carries a task-AC digest, so the first pass revokes nothing retroactively. Rows created after Slice 2 carry a digest and are revoked only when the task's AC text changes.

---

## 10. Risks, and the decisions I will defend

1. **Revoking `qa_agent` and `accepted` rows is a bigger blast radius than the task title suggests.** It is what AC2 asks for ("every approval type"), and it is the correct semantics — but it will produce visible re-approval churn on live tasks whose ACs are edited. **Decision D4** owns this; if Quinn wants the narrower reading (only `tech_design` and `spec` revoked), that is a one-line change to the type list in Slice 3 — but then the `a610bbf9` instance in the task body stays broken.
2. **The `qa_agent` family cannot be compared at the relock path.** Its digest is over the PR body (F3), and the API cannot recompute it without a GitHub fetch. The design therefore invalidates `qa_agent` rows by *the task's AC change*, not by a digest comparison, and leaves the PR-body comparison to the existing Rust drift pass. **Decision D4.** The two mechanisms are complementary and do not overlap: one says "the task's ACs changed", the other says "the PR's evidence changed".
3. **A domain-separated prefix is a value-format convention, not a schema constraint.** Nothing in the database enforces that a `tech_design` row's digest carries the prefix. The mitigation is that the only writer (Slice 2) is the single choke point and the only reader (Slice 3) checks the prefix — a row written by hand or by a future script without the prefix reads as *unbound*, which is the conservative outcome (no spurious revocation), not as a mismatch.
4. **The Rust crate is untouched, by choice.** Any change to the `qa_agent` attestation format would invalidate the live pin on `a610bbf9` and, worse, would make the Rust drift pass compare a prefixed stored value against an unprefixed live value — reporting drift on every grant and revoking QA approvals fleet-wide. Slice 4 states the non-change explicitly so a future reader does not "fix" it.
5. **The description is the source of truth for the AC list.** If the ACs later live somewhere else (a spec file, an initiative), the binding silently follows the description and the two can drift. `docs/systems/tasks.md` will state that the task description is the binding surface (D1), so the next reader knows which side is authoritative.

---

## 11. Open questions for Quinn

1. **Scope of the invalidation (D4).** Revoke every stale approval type (`spec`, `tech_design`, `qa_agent`, `accepted`) — the reading AC2 takes — or only the ones that carry a task-AC binding (`tech_design`, and `spec` as today)? My recommendation is the former: it is the only reading under which the `a610bbf9` instance stops being a live defect.
2. **The deliberate-revision path.** Should `resyncSpecChecksum` (Tom/Quinn's "I am revising the ACs on purpose") also revoke the design and QA approvals, or is it intended as a way to keep them alive across an intentional AC revision? Today the answer in this design is "it revokes", because the design certified the old text. If you want an explicit "revise and keep" affordance, that is a second, separate task — I do not want to smuggle a bypass into this one.
3. **Naming.** `taskac:v1:` is my proposal for the family prefix. If you would rather the column carry the family in a structured way, that is a schema change and a different design.

---

*Written by Rowan (Staff Engineer) for task `7ef87027`. Implementation starts only after Quinn approves the `tech_design` row against this document; per `WORKFLOW.md`, the implementation branch is `task-7ef87027-ac-binding-rowan` and the PR is opened as a draft once the design is approved.*
