---
status: approved
task_id: 221d02ad-4157-4626-b496-bb59a64a6dcf
product_spec: brain/tasks/specs/in-progress/structured-acceptance-criteria-field-2026-12-29.md
shipped_pr: null
shipped_date: null
---

# Tech design — Structured acceptance-criteria field on tasks

## Product intent

Tom's call (Telegram, app-tasks, 2026-12-29): make acceptance criteria a **real structured field on the task
resource** — a list of entries, each carrying a status (not yet met / met / maybe / deferred) — instead of text
parsed out of the markdown description, and update every call site that currently grades or reads ACs from
markdown to use the structured field instead. Embedded ACs in the description are blocked entirely once this
ships.

**Why now.** This is the 4th-5th instance of one defect family (`6bf6e9a4`, `307cb2d3`, `58e5523b`): a description
whose AC text is in a shape the parser does not expect is graded against **zero** criteria and passes vacuously.
The shipped creation-time gate (`services/tasks-api/src/lib/taskAcFormat.ts`, 2026-12-24) only rejects a
*malformed attempt*; a description with no AC-shaped content at all still passes untouched. A structured field
removes markdown-shape parsing from the equation and closes the class rather than the next shape in it.

**Scope summary.** One new first-class field on the Tasks API resource, a migration of every existing task's
criteria into it, and a switch of every reader (Rust Lobster, Ash, content-tasks Python, Tasks UI) from
"parse markdown" to "read the field". The **PR body** keeps its markdown `- [x] AC<n>:` lines — that is
delivery evidence, not task-side state (AC7).

## Task, branch, worktree, repositories

| | |
|---|---|
| Task | `221d02ad-4157-4626-b496-bb59a64a6dcf` — "🔧 Structured acceptance-criteria field on tasks — replace markdown-parsed ACs" |
| Task type / status | `feature`, `ready`, assignee Rowan, `tech_design` gate outstanding (owner Quinn) |
| Branch | `task-221d02ad-structured-acceptance-criteria-field` |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-221d02ad-structured-acceptance-criteria-field` |
| Primary repo | `Stoffer-Industries/sindustries` (Tasks API, feature-task Rust, apps/tasks) |
| Secondary repo | `Stoffer-Industries/workspace` — holds the product spec; **read-only** for this work |
| Product spec | `brain/tasks/specs/in-progress/structured-acceptance-criteria-field-2026-12-29.md` (Tom's approved spec) |

**Sibling work this design collides with (must be sequenced, see Risks).** Task `7ef87027` ("tasks-api: bind
tech_design approvals to the AC section they certified (digest, not checksum)") has an approved design and reads
the **description's** AC section to compute the digest that binds a `tech_design` approval to the criteria it
certified. This design moves that source from the description to the structured field. `7ef87027` must either
land **after** M2 below, or be re-pointed at `acDigest` in the same series.

## Service boundary and data ownership

**Natural source of truth: API-owned contract/resource.** The Tasks API owns the task record; acceptance
criteria are part of that record, so the API owns them. Not UI-local state (the UI edits, but does not own,
criteria), not workflow-local state (the Lobster grades, but does not own, criteria), and not a shared package
(see the deliberate non-goal below).

- **Owner:** `services/tasks-api` — schema, routes, migration, and the normative vocabulary.
- **Consumers:** `agents/workflows/feature-task` (Rust), `agents/ash` (TypeScript), `agents/workflows/content-tasks`
  (Python), `apps/tasks` (React UI), `agents/skills/ops/tasks-api` (client + queue projection).
- **Why the existing services are appropriate:** the criteria already live on the task record and are already
  graded by the Lobster; there is no second domain to extract. No new service, no new deploy surface.
- **Data ownership:** one row set per task, owned by the API. No other service writes criteria. The Lobster and
  Ash **read**; they do not write (see the "who may set `met`" open question).
- **Cross-service contract:** the field's shape and the status vocabulary are a cross-service contract. The
  existing mechanism for keeping a contract identical across TypeScript/Rust/Python is a **parity test**
  (`CANONICAL_AC_BULLET_PATTERN` is already exported as a string so the TS gate and the Rust gate can assert
  byte-identity — `services/tasks-api/src/lib/taskAcFormat.ts` comments this explicitly). This design extends
  that mechanism rather than inventing a shared build-time package, which would be a new cross-language build
  surface with no precedent in this repo. **Deliberate non-goal:** a new shared package across TS/Rust/Python.

## `.openclaw` boundary

None of this work writes to `~/.openclaw/`. The product spec under `brain/tasks/specs/in-progress/` is **read**
by this design and is not modified; moving it from `in-progress/` to `open/` is Quinn's/Tom's lane and is not
owed here. The design artefact itself lives in the repo at `docs/specs/structured-acceptance-criteria-field-tech-design.md`
on the implementation branch. No `.openclaw-needed` comment is required.

## Data model

### New relational child table (consistent with `TaskApproval` / `TaskAttentionOwner` / `TaskTag`)

```prisma
enum AcStatus {
  pending
  met
  maybe
  deferred
}

model TaskAcceptanceCriterion {
  id         String   @id @default(uuid()) @db.Uuid
  taskId     String   @db.Uuid
  label      String            // "AC1", "AC2", ... assigned by position, stable thereafter
  text       String            // the criterion's verbatim text
  status     AcStatus @default(pending)
  position   Int               // 0-based display order
  createdAt  DateTime @default(now())
  updatedAt  DateTime @updatedAt
  @@unique([taskId, label])
  @@index([taskId])
}
```

- A **relational child table**, not a JSON column: criteria need stable identity (per-row status writes without
  lost updates), ordered display, and per-row audit. A JSON array on `Task` would make AC5's per-criterion
  update a whole-array read-modify-write and would race two editors.
- `label` is assigned in position order at create time (`AC1`, `AC2`, …) and is **stable thereafter** — it is the
  join key the PR body already uses (`- [x] AC3: …`), so AC7's matcher can key on it.

### New column on `Task`

```prisma
acDigest String?   // sha256 over the canonical serialisation of (label, text, status) in position order
```

`acDigest` replaces the AC part of the current description-based drift detection (AC6). It changes only when a
criterion's **text or status** changes — never when prose elsewhere in the description changes. The existing
`specChecksum` stays, scoped to the spec section only.

## API contract changes

| Route | Change |
|---|---|
| `GET /tasks/:id` | Adds `acceptanceCriteria: [{id,label,text,status,position}]`. Empty array when the task has none. |
| `GET /tasks/:id/workflow-projection` | **Must** also carry the criteria (label + text + status + `acDigest`). The compact projection is what the Lobster reads; if the criteria are missing from it, every AC gate costs a full detail read — the exact cost `ea61dc67` exists to remove. |
| `POST /tasks` | Accepts `acceptanceCriteria: [{text, status?}]`. Labels are assigned server-side by position. |
| `PUT /tasks/:id/acceptance-criteria` | Replaces the whole set (used by the migration and by bulk tooling). Server rejects a set whose labels are not `AC1..ACn` in order. |
| `PATCH /tasks/:id/acceptance-criteria/:criterionId` | Updates **one** criterion (text and/or status). This is what the UI calls, so two editors cannot lose each other's change. |
| `POST`/`PATCH /tasks/:id` (description) | See AC3 rollout below. |

**Description gate (AC3), staged so the fleet is not broken in one step.**

- **Phase 1 — read + migrate.** The structured list is authoritative where it exists; the description may still
  carry markdown ACs. The backfill migration populates the list for every existing task.
- **Phase 2 — dual-write with auto-import.** On create/update, if the description contains AC-shaped content,
  the API **imports** those criteria into the structured list (label by position, `met` for `- [x]`, `pending`
  for `- [ ]`) and **strips** the AC section from the stored description, returning the imported criteria in the
  response. Agents that still write markdown keep working; the description becomes prose-only by default.
- **Phase 3 — hard reject.** Once every call site below has migrated, a description containing AC-shaped content
  is **rejected** with HTTP 400 and a stable code `AC_SECTION_NOT_ALLOWED`, naming the offending line. The
  auto-import path is removed in the same milestone. **Phase 3 is the ship criterion for AC3.**

The existing `findAcFormatViolation` splits: the "not canonical" check moves to the structured list (a criterion
entry must have non-empty text; labels are server-assigned), and the description check becomes
`findEmbeddedAcSection`, returning `AC_SECTION_NOT_ALLOWED`.

**"AC-shaped content"** is the detector already shipped in that file (`AC_LABELLED_ITEM` — any list item whose
first token is an AC label, in any shape — plus `AC_SECTION_HEADING`). Phase 3 rejects both.

## Migration mechanics (AC4)

Script: `services/tasks-api/scripts/migrate-task-acceptance-criteria.ts`.

1. **Dry run (default).** Iterate every non-archived task in batches; parse the description with the **shared**
   parser — the TypeScript side reuses `CANONICAL_AC_BULLET_PATTERN`, whose string is asserted byte-identical to
   the Rust `CANONICAL_AC_LINE_RE` by the existing parity test, so the migration and the gate cannot disagree.
2. **Report.** Per task: criteria found, parsed, unparseable (line + reason), and the state each maps to
   (`- [x]` → `met`, `- [ ]` → `pending`). Summary totals and a machine-readable JSON report.
3. **Apply.** Idempotent and resumable: skip tasks that already have a criteria set unless `--force` is passed.
   Insert rows and compute `acDigest` per task.
4. **Verify.** For every migrated task, re-read and assert: criterion count matches, each label/text matches the
   parsed source, each status matches the source checkbox, and `acDigest` equals a recomputation. Any mismatch
   is reported and the task is left flagged, not silently passed.
5. **Rollback.** The migration only **adds** rows and a column; rollback is `DROP TABLE` + `DROP COLUMN`. In
   Phase 1 the description is never mutated, so there is nothing to restore.

**`maybe` and `deferred` have no markdown precedent.** Today's descriptions encode only `- [x]` / `- [ ]`, so the
migration can only produce `met` and `pending`. It cannot invent `maybe`/`deferred` states, and it does not try.
Any historical "deferred" intent lives in comments, not in the description; the migration report lists the tasks
whose comments mention a deferral so a human can review them.

## Implementation plan (milestones)

Each milestone is independently mergeable and individually revertible.

### M1 — schema, API surface, migration (repo: sindustries)

- Prisma: `TaskAcceptanceCriterion` + `AcStatus` + `Task.acDigest` + migration SQL.
- Routes: `GET`/`POST`/`PATCH` project the field; `PUT`/`PATCH /tasks/:id/acceptance-criteria[/:id]` as above.
- `scripts/migrate-task-acceptance-criteria.ts` (dry-run → apply → verify).
- Tests: API contract tests for create/read/update-one/replace; migration tests over fixtures covering
  canonical, prose, malformed, empty, and multi-section descriptions.

### M2 — tasks-api call sites + projection + drift (repo: sindustries)

- `services/tasks-api/src/lib/taskAcFormat.ts` — split the gate (see above).
- `services/tasks-api/src/routes/tasks.ts` — wire the gate into `POST`/`PATCH`.
- `services/tasks-api/src/routes/tasks/_spec.ts` — `specChecksumForDescription` keeps the spec section;
  AC drift moves to `acDigest`.
- `services/tasks-api/src/routes/tasks/_workflowProjection.ts` — carry the criteria (label/text/status) and
  `acDigest`.
- `agents/skills/ops/tasks-api/tasks_api_client.py` — expose the field; keep the compact projection as the
  default read path.

### M3 — Lobster / Ash read the structured field (repo: sindustries)

- `agents/workflows/feature-task/src/ac_parsing.rs` — `parse_ac_entries`, `scoped_ac_entries`,
  `task_description_acs` read the structured field. **The markdown parser is retained, narrowed, for one job
  only: parsing the AC lines out of a PR BODY** (AC7 evidence matching).
- `agents/workflows/feature-task/src/ac_check.rs`, `ac_audit.rs`, `verify_delivery.rs`,
  `qa_evidence_attest.rs`, `api_client.rs` — read criteria from the field; `verify_delivery.rs` matches the PR
  body's markdown AC lines against the structured entries.
- `agents/ash/src/verify.ts` — read the field; keep the trailing-evidence strip.
- A CI test asserts that the canonical AC bullet pattern is used **only** by the PR-body matcher outside the
  migration script and the API gate (so a new markdown reader cannot creep back in).

### M4 — content-tasks Python + Tasks UI (repos: sindustries)

- `agents/workflows/content-tasks/scripts/check_off_quinn_acs.py` — set a criterion's status through the API
  instead of editing markdown.
- `apps/tasks/src/components/TaskEditor.jsx` (and siblings) — render and edit the criteria list with a status
  control; the description editor no longer renders AC checkboxes.
- `apps/tasks/SPEC.md` — update the behavioural contract for the editor (user-visible behaviour changes).
- E2E: "edit a criterion's status in the UI and see it persist" and "the description editor rejects/does not
  offer embedded ACs".

### M5 — rollout to Phase 3 + docs (repo: sindustries)

- Phase 2 auto-import/strip, then the Phase 3 hard reject, in one PR with the flag flip as the deploy switch.
- `docs/systems/tasks.md` — document the structured AC model, the vocabulary, the routes, and the Phase 3 rule.
- Close the migration's verification report; remove the temporary dual-read paths.

## Test plan — AC-by-AC verification matrix

| AC | Verification | Layer | Where |
|---|---|---|---|
| **AC1** criteria created/updated through the API as a structured list with a status, independent of the description | create + read + `PATCH /tasks/:id/acceptance-criteria/:id` (status change) + update text, with a description that carries no AC section | API integration | `services/tasks-api` route tests |
| **AC2** every reader uses the structured list, not markdown | (a) a task whose **description omits AC text entirely** but whose structured list is populated is graded against its criteria (the vacuous-pass case inverted); (b) the CI grep gate: no markdown AC reader outside the PR-body matcher; (c) the projection carries the criteria so a projection-only read sees them | unit + CI grep gate + integration | feature-task Rust tests, Ash, content-tasks Python, `taskAcFormat.ts` parity test |
| **AC3** a description can no longer carry its own AC section | POST/PATCH with an AC-shaped description → 400 `AC_SECTION_NOT_ALLOWED`, naming the line; after Phase 2 the same input is imported and stripped instead | API integration | tasks-api route tests |
| **AC4** every existing task migrated, same count and same met/unmet state | dry-run report + apply + verify (count, labels, texts, statuses, digest) over the **whole** task population, with the report archived as CI/task evidence | script + data verification | `scripts/migrate-task-acceptance-criteria.ts` |
| **AC5** a criterion's status can be set by a human or an agent through the UI, not by hand-editing markdown | UI: change a status, save, reload, see the new status; the same write through the API as an agent | **E2E** (app) + API integration | `apps/tasks/test/e2e/` + route tests |
| **AC6** drift detection fires on criteria change, not on prose change | edit prose only → `acDigest` unchanged, no drift; edit a criterion's text or status → `acDigest` changes, drift fires | unit + API integration | tasks-api drift tests |
| **AC7** PR delivery-evidence matching still works, with the task side read from the structured field | a PR body with `- [x] AC3: <text> (evidence)` matches the structured entry `AC3` by label **and** text; a PR body whose text no longer matches the structured entry does **not** contribute evidence; the AC-text comparison stays byte-exact after normalization | unit (Rust) + integration | `verify_delivery.rs`, `ac_check.rs` |

**E2E is planned for the UI AC (AC5)** because it is the only user-visible surface change. The other ACs are
API/workflow contracts with no user-facing flow, so E2E would be disproportionate; their fallback layer is the
integration/unit layer named in the matrix.

## Risks and mitigations

1. **Cost regression in the Lobster's read path.** If the criteria are missing from the compact projection, every
   AC gate needs a detail read — the exact regression `ea61dc67` exists to prevent. *Mitigation:* the projection
   carries the criteria in M2, before any consumer switches in M3.
2. **`7ef87027` collides.** Its approved design binds a `tech_design` approval to the digest of the description's
   AC section. After M2 that source is `acDigest`. *Mitigation:* sequence `7ef87027` after M2, or re-point it at
   `acDigest` in the same series. It must not land against the old source after M2 ships.
3. **Fleet-wide breaking change.** Hard-rejecting markdown AC descriptions breaks every agent that still writes
   them. *Mitigation:* the Phase 1→2→3 rollout above; Phase 3 is the last step, not the first.
4. **Cross-language vocabulary drift.** The status set and the label format are used by TypeScript, Rust and
   Python. *Mitigation:* extend the existing byte-identical parity test to cover the status vocabulary and the
   label format, not just the bullet regex.
5. **Whole-population migration.** ~678 task rows including archived ones. *Mitigation:* dry-run report first,
   idempotent resumable apply, per-task verification, additive-only rollback.
6. **Who may set `met`.** The structured field makes a checkbox a first-class status, which invites agents to
   tick their own criteria. *Mitigation:* this is open question 1 below — the recommendation is that the status
   field is the **human/QA gate's** surface and that `met` requires the same evidence the PR body requires.
7. **Phase 2 auto-strip changes stored descriptions.** Auto-import rewrites a description on create/update.
   *Mitigation:* Phase 2 is behind the same flag; the stripped content is returned in the response and the
   original description is retained in the audit trail.

## Open questions (for Quinn, and Tom where product intent is involved)

1. **Who may set `met`?** Recommendation: agents and humans can both set `pending`/`maybe`/`deferred`, but `met`
   requires delivery evidence (the same evidence the PR body carries), so the structured status cannot become a
   cheaper way to close work than today's checkbox. Tom's call, because it changes who owns acceptance.
2. **Does `deferred` need a reason field?** Recommendation: no — status only, with the reason in a task comment.
   A reason column adds a second thing to keep in sync for no consumer that reads it today.
3. **Should the migration promote anything to `maybe`/`deferred`?** Recommendation: no. The markdown carries no
   such state; the migration reports the candidates and a human decides.
4. **Does the `spec` approval's checksum also move to the structured field?** Recommendation: no — `specChecksum`
   stays description-scoped; `acDigest` is a separate, additive digest.
5. **Should the PR body's AC lines ever become structured?** Recommendation: no (AC7 keeps them markdown). PR
   bodies are evidence artefacts, not task state, and the Lobster's evidence matcher already handles them.

## Definition of done for this design

- The doc is committed on `task-221d02ad-structured-acceptance-criteria-field` and linked from the task as
  `[tech-design] <blob URL>`.
- Quinn reviews the open questions above, then grants (or withholds) the structured `tech_design` approval.
- Implementation starts only after that approval, milestone by milestone, per the plan above.
