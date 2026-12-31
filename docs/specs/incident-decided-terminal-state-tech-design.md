---
status: draft
task_id: 79b67168-68b9-479e-baae-46ab0e3ad59a
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Incident schema: a decided terminal state

## 1. Summary

The agent incident schema has no terminal state for a finding that is **true but consciously decided against**. Every such entry must therefore stay `watching` forever and be re-measured on every heartbeat pass. This design adds a `decided` terminal state to the incident contract and wires it through every consumer that decides whether an incident is still open.

The state name `decided` is the implementer's choice (the task leaves it open) subject to three constraints from the task text: a decided entry is **terminal**, is **never re-armed or re-measured**, and is **distinguishable** from `resolved` / `false_positive` / `archived`.

## 2. Task, branch, worktree, repos

| Item | Value |
|---|---|
| Task | `79b67168-68b9-479e-baae-46ab0e3ad59a` — "Give the incident schema a decided terminal state so consciously-accepted findings stop being re-measured forever" |
| Task type | `code` (code-task workflow; tech design gate optional but this is a schema contract change, so a design is posted) |
| Repo | `Stoffer-Industries/sindustries` |
| Branch | `task-79b67168-incident-decided-terminal-state` |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-79b67168-incident-decided-terminal-state` |
| Base | `origin/main` @ `71fed2de` |
| Product spec | n/a — this is an internal contract change; the authoritative statement of intent is the task description |
| Sibling task | `183c9a57` ("Stop the incident queue silently dropping stale entries") touches the same two modules. **Out of scope here** — see §11 Open questions. |

## 3. Problem statement

`agents/schemas/agent-incident-state.schema.json` → `$defs.incident.properties.status.enum` is currently
`["watching","escalated","resolved","false_positive","archived"]`, and the file contains 0 occurrences of `decided`.

The three terminal states that do exist each mean something different from "we looked and consciously decided not to act":

- `resolved` — the condition was fixed.
- `false_positive` — the condition was not true.
- `archived` — the record was retired; it does not assert anything about the condition.

A **true** finding that an operator has deliberately decided not to act on has no home. It must be carried as `watching` and re-measured forever. This is not hypothetical: Quinn's sibling incident entry `accepted-approval-revoked-never-reseeded` sits at 84 attempts / recurrence 7 for exactly this reason, and `incident-schema-has-no-decided-terminal-state` itself has been re-measured and re-armed 40 times (recurrence 8) with no work item behind it. This task is that work item.

The class is **latent**: an instance scan over the union of both registries (307 records, 69 active) found 0 entries carrying an operator-decided marker, so the gap exists but nothing has used it — because nothing could.

### 3.1 The trap that makes the obvious fix wrong

`agents/lib/incident_state.py` has **two** independent status sets, and the obvious one-line change is not enough:

- `VALID_STATUSES` (line 95) — the set `_coerce_status()` accepts. **Any status not in this set is silently coerced to `"watching"`** (line 124-136).
- `INACTIVE_STATUSES` (line 98) — the set `active_incidents()` filters on (line 515-525).

So if only the JSON Schema enum were extended, a written `decided` entry would parse back as `watching` — **the exact re-measure-forever behaviour this task exists to remove**, reintroduced silently and invisibly. The schema change and both constant changes must land in the same commit, and a regression test must assert that normalisation preserves `decided` rather than merely that the queue excludes it.

## 4. Scope

**In scope**

1. The status contract: schema enum + the parser's terminal-state rule.
2. Every consumer that decides "is this incident still open?" — the parser, the queue, the archiver.
3. The agent instruction files that perform the re-arm, so a decided entry is never re-armed by an agent that reads the state file directly.
4. The system doc, which is the source of truth for this contract.
5. Regression tests at the layer where each guarantee is actually enforced.

**Out of scope**

- Migrating any live incident entry to `decided` — there are 0 live candidates, and the live state files live outside this repo.
- Any change to the Tasks API, task gates, or the `attentionOwners` plane. Task-level waits are explicitly not incidents (see `docs/systems/agent-incidents.md`).
- The sibling task `183c9a57`.
- The frozen eval fixtures under `agents/evals/cases/pr-contract-review/fixtures/` — `case.json` states the fixture is "a frozen snapshot of the PR head, so the case does not change as the live PR moves". Those copies of `incident_state.py` deliberately keep the old status sets.

## 5. Source of truth and ownership boundary

**Natural source of truth: a shared contract consumed by several agents** — not UI state, not an API resource, not a database table.

- The **contract** is `agents/schemas/agent-incident-state.schema.json` (JSON Schema 2020-12). It is the superset both Quinn's and Lox's state files must conform to.
- The **behavioural rule** (what "terminal" means) is owned by exactly one module: `agents/lib/incident_state.py`'s status constants.
- The **consumers** are `agents/lib/incident_queue.py` (the published operator queue), `scripts/ops/archive_incident_state.py` (the retirement utility), and the two agent heartbeat definitions.

**Why not a second source of truth:** `incident_queue.py` has no status branching of its own today — it selects through `reportable_incidents()` → `active_incidents()`. Adding a `TERMINAL_STATUSES` set to the queue, or an `if status == "decided"` branch, would duplicate the rule in a second module and create the drift the system doc warns about. **The queue needs no new branch; the fix is upstream in the parser.**

**Durability over a shim:** the durable form of this change is "one terminal-set constant, consumed everywhere". The interim shim — a queue-local filter, or a doc-only rule that agents are trusted to follow — would leave the same class of bug in place whenever a new consumer is added. The durable form is about as easy as the interim one here, so this design takes the durable form.

**Service boundary:** no new service, no new route, no new table, no cross-service dependency. The change is confined to one repo and to the shared workspace library both agents already import. `docs/ARCHITECTURE.md` is unchanged by this work because no boundary moves.

## 6. Data model / contract changes

### 6.1 The contract (`agents/schemas/agent-incident-state.schema.json`)

`$defs.incident.properties.status.enum` gains `"decided"`. The property `description` is extended to define it alongside the existing states:

> `decided` = the finding is **true** and an operator has consciously decided not to act on it; it is a terminal state and requires no further re-measure or re-arm.

The description must state plainly that `decided` is **not** a claim that the condition was fixed (that is `resolved`), **not** a claim that it was untrue (that is `false_positive`), and **not** a retirement (that is `archived`). The distinction is the whole point of the state.

No new field is added. The enum extension is backwards compatible: every existing value still validates.

### 6.2 The behavioural rule (`agents/lib/incident_state.py`)

- `VALID_STATUSES` gains `"decided"` — so `_coerce_status()` preserves a written `decided` instead of coercing it to `watching` (§3.1). **This is the load-bearing change.**
- `INACTIVE_STATUSES` gains `"decided"` — so `active_incidents()` excludes it exactly as it excludes `resolved` / `false_positive` / `archived`, and therefore `reportable_incidents()` and `needs_tom()` exclude it too.

`active_incidents()`'s docstring currently explains that it is "deliberately separate from `resolved`: an archive does not claim that the underlying condition was fixed". The same reasoning applies to `decided` — a decided entry is not open work, but it does not claim the condition was fixed either. The docstring is extended to say so.

### 6.3 The consumers

- `agents/lib/incident_queue.py` — **no code change.** `build_queue()` selects through `reportable_incidents()`, so a decided entry is excluded before the actionable/monitored split and the published counts stay internally consistent. The deliverable for this file is the regression test that proves it (§8).
- `scripts/ops/archive_incident_state.py` — `INACTIVE` gains `"decided"`. The archiver skips records whose status is already inactive (line 120) and rewrites everything else it retires to `status: "archived"` with `archiveOriginalStatus` preserved (lines 127-131). Without this change, a decided record that also matched the archiver's stale/task-derived criteria would be **rewritten from `decided` to `archived`**, destroying exactly the distinction the task requires ("distinguishable from `resolved` / `false_positive` / `archived`") and erasing the operator's decision from the audit trail. Adding `decided` to `INACTIVE` keeps the record as decided.
- `agents/definitions/quinn/HEARTBEAT.md` and `agents/definitions/lox/HEARTBEAT.md` — Lox's heartbeat "advance[s] existing unresolved entries whose retry/verification is due" and skips "resolved/future-retry entries"; Quinn's "updates existing Quinn entries in place". Both agents read the state file directly, so a parser-only fix does not stop an agent from re-arming a decided entry on its own schedule. Each heartbeat file names `decided` in its skip list: a decided entry is terminal and is never re-armed, re-measured, or re-scheduled.

These definition files are agent instruction files in this repo. They are synced into each agent's workspace by `scripts/ops/sync-agent-definitions.sh` from `origin/main`, so after merge both agents pick the rule up with no `.openclaw` change (§9).

## 7. Implementation plan

Ordered so that no intermediate state is unsafe:

1. `agents/schemas/agent-incident-state.schema.json` — extend the enum and the `status` description.
2. `agents/lib/incident_state.py` — extend `VALID_STATUSES` **and** `INACTIVE_STATUSES`; extend the `active_incidents()` docstring.
3. `scripts/ops/archive_incident_state.py` — extend `INACTIVE`.
4. `docs/systems/agent-incidents.md` — document the state (§6.4 below).
5. `agents/definitions/quinn/HEARTBEAT.md`, `agents/definitions/lox/HEARTBEAT.md` — name `decided` in the skip/never-re-arm rules.
6. Tests (§8).

Steps 1-3 land in one commit so there is no window in which the schema accepts a status the parser silently rewrites.

### 6.4 Documentation (`docs/systems/agent-incidents.md`)

- **Data contract table** — the `status` row's type list gains `"decided"`, and its description states that `decided` means "true and consciously decided not to act", and that it is distinct from `resolved` / `false_positive` / `archived`.
- **API surface** — `active_incidents()` and `reportable_incidents()` bullets state that decided entries are excluded.
- **Runbook notes** — a new subsection "**Marking an incident decided:**" alongside "Marking an incident resolved" and "Archiving historical noise": set `status: "decided"`, record who decided and when (the `details` object is open and is the right home — the schema requires no new top-level field), and state the rule that a decided entry is **not re-armed or re-measured** by the heartbeat. It must also state when to use `decided` *instead of* `resolved` / `false_positive` / `archived`, since choosing wrongly is the failure mode this state exists to prevent.
- **Lifecycle / update rules** — unchanged, but this change is the worked example of that rule's ordering (doc → schema → normaliser → tests → agent HEARTBEAT.md).
- Frontmatter: `last_updated` refreshed; `related_pr` set when the PR is opened.

## 8. Test plan and AC verification matrix

No user-facing app flow is involved — this is an internal contract between two agents and one shared library. E2E coverage is therefore not applicable; the guarantee is a behavioural guarantee of a library contract, verified at the unit and CLI levels. The closest thing to an end-to-end check is the CLI roll-up (`python3 -m agents.lib.incident_queue`), which is exercised as a subprocess so the exit code and the rendered text are both covered.

CI discovery (`ci.yml:133`) runs `python -m unittest discover -s agents/lib -p 'test_*.py'`, so tests placed in `agents/lib/` run automatically with no CI change.

| AC | Requirement | Verification | Layer |
|---|---|---|---|
| AC1 | Schema gains a decided terminal state in `$defs.incident.properties.status.enum`, documented with its meaning | `test_decided_is_a_valid_schema_status` — `validate_with_schema()` accepts an entry with `status: "decided"`, and the schema's own `description` text for `status` names `decided` | unit (`agents/lib/test_incident_state.py`) |
| AC1 | — | `test_schema_enum_contains_decided` — asserts `"decided" in schema["$defs"]["incident"]["properties"]["status"]["enum"]` | unit |
| AC2 | `active_incidents()` excludes decided exactly as it excludes resolved / false_positive / archived | `test_decided_is_not_active` — a decided entry is absent from `active_incidents()` | unit |
| AC2 | `reportable_incidents()` excludes it | `test_decided_is_not_reportable` — decided entry with a fresh `lastCheckedAt`, `needsTom: True`, `severity: "critical"` is absent from `reportable_incidents()` and from `needs_tom()` | unit |
| AC2 | The heartbeat re-arm path can never re-arm or re-schedule a decided entry | `test_decided_survives_normalisation` — a state file whose entry says `decided` parses with `status == "decided"` (not coerced to `watching`); this is the assertion that fails if `VALID_STATUSES` is missed | unit |
| AC2 | — | `test_decided_entries_are_never_re_armed` — the terminal rule is derived from the parser's own terminal set (`INACTIVE_STATUSES`), so any re-arm that starts from the active set cannot select a decided entry. Asserts `"decided" in INACTIVE_STATUSES` and that `active_incidents()` over a mixed registry returns only the non-terminal entries | unit |
| AC3 | `build_queue()` / `render_text()` handle the state with no unhandled-status branch; decided counts as neither actionable nor monitored nor reportable; published count keys stay consistent | `test_decided_record_is_counted_nowhere` — a decided `needsTom`/critical entry yields `counts.reportable == 0`, `actionable == 0`, `monitored == 0`, and appears in neither list | unit (`agents/lib/test_incident_queue.py`) |
| AC3 | — | `test_counts_stay_consistent` — `actionable + monitored == reportable` for a mixed registry containing a decided entry | unit |
| AC3 | — | `test_queue_cli_renders_a_decided_registry_as_zero` — the CLI subprocess renders `Incident queue: 0 actionable, 0 monitored.` and exits 0 (not 3) | integration (CLI subprocess) |
| AC4 | The doc documents the state, when to use it versus the other terminal states, and the never-re-armed rule | `test_agent_incidents_doc_documents_the_decided_state` — asserts `docs/systems/agent-incidents.md` names `decided` in the status contract row and in the runbook notes, and states the not-re-armed rule. A doc that drifts from the code is exactly the defect class the repo's review eval targets, so the doc is asserted, not assumed | unit (doc contract) |
| AC5 | A regression test proves a decided entry is excluded from the published and rendered queue and is not returned by `active_incidents()`, and the existing suites stay green | The AC2/AC3 tests above; plus the full `agents/lib` suite stays green | unit |
| AC5 | — | `test_archiver_leaves_a_decided_record_alone` — `scripts/ops/archive_incident_state.py` skips a `decided` record (it must not be rewritten to `archived`). The script lives outside any CI discovery root, so this test lives in `agents/lib/` and loads it by path | unit |

Existing suites that must stay green: `agents/lib/test_incident_state.py`, `agents/lib/test_incident_queue.py`, and the whole `agents/lib` discovery set.

## 9. `.openclaw` boundary

None required for this change. Everything lives in `Stoffer-Industries/sindustries`:

- The schema, the parser, the queue, the archiver, the doc, and the agent definition files are all repo files.
- The live incident state files (`brain/state/quinn-ops-state.json`, `brain/state/lox-incident-state.json`) live in the workspace and are **not** committed. There are 0 live `decided` candidates, so no live state write is part of this task.
- The agent HEARTBEAT.md files edited here are the *definitions*; `scripts/ops/sync-agent-definitions.sh` copies them into each agent's workspace from `origin/main` on its next sync pass, so no per-agent workspace edit is needed.

## 10. Migration and rollback

**Migration:** none. The enum extension is additive and backwards compatible — every existing state file still validates. `_coerce_status()` continues to map unknown legacy values to `watching`, so a file that somehow carries `decided` before this change still reads (as `watching`) rather than failing.

**Rollback:** reverting this change while a live entry is in the `decided` state is a real hazard: the reverted schema would reject `decided` at validation time, and the reverted parser would coerce it to `watching` — silently re-opening a decided entry and restoring the re-measure-forever behaviour. So the rollback procedure is: (1) rewrite any live `decided` entries to `archived` (or to `resolved` where that is the honest state) **before** reverting; (2) then revert the commit. There are no live `decided` entries today, so the rollback is a clean revert today; the note matters for the day one lands.

## 11. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| The enum is extended without `VALID_STATUSES`, so `decided` is silently coerced back to `watching` — the bug returns invisibly | High (the whole task) | Schema + both constant changes in one commit; `test_decided_survives_normalisation` asserts the round trip (§3.1) |
| A consumer branches on status somewhere this design missed and treats `decided` as open | Medium | Every status consumer was enumerated by grep across `agents/`, `scripts/`, `docs/` (not `agents/evals/cases/**`, which is frozen). The archiver was the one that would have been missed by reading only the queue path (§6.3) |
| An agent's heartbeat re-arms a decided entry by reading the state file directly, bypassing the parser's active set | Medium | Both agent HEARTBEAT.md files name `decided` in their skip list in this same change (§6.3) |
| A decided record is rewritten to `archived` by the archiver, losing the operator's decision | Medium | `decided` added to the archiver's `INACTIVE`; regression test (§8, AC5) |
| The sibling task `183c9a57` touches the same two modules, so the two branches conflict on merge | Low | This branch is scoped to `79b67168` only; `183c9a57` is re-based by whoever takes it |
| The frozen eval fixture keeps the old status sets and a future reader mistakes it for live code | Low | Fixture left untouched by design; the eval case documents that it is a frozen snapshot |

## 12. Open questions for Quinn

1. **Scope vs sibling `183c9a57`.** The task description says batching both in one branch is "fine and preferred". This design deliberately does **not** batch: the lobster treats ACs appearing in a merged PR body as "covered by implementation", so mixing two tasks' ACs into one branch would produce a false coverage signal for one of them. Proposal: two branches, merged in either order; the queue module is shared but the changes do not overlap textually. Confirm, or overrule.
2. **Operator-decision metadata.** The schema requires no new top-level field, so the decision (who decided, when, why) would live in the open `details` object. A dedicated `decidedAt` / `decidedBy` field would be more legible but widens the contract, and the system's own lifecycle rule says a new top-level field means doc → schema → normaliser → tests → agent HEARTBEAT.md. Proposal: `details` only, for now. Confirm.
3. **Does `decided` imply `nextRetryAt` is cleared?** A decided entry is terminal, so a leftover future `nextRetryAt` is meaningless but harmless (the entry is excluded from the active set anyway). Proposal: leave the field untouched — the record's own history is worth keeping.
4. **Naming.** `decided` is proposed. Alternatives: `accepted_risk` (implies a risk framing this task does not require), `wont_fix` (implies the finding is not worth fixing rather than consciously not acted on), `no_action` (ambiguous between "not true" and "decided"). Confirm `decided` or name a different one.

## 13. Related specs, tasks, and PRs

- **Task:** `79b67168` — this design.
- **Sibling task:** `183c9a57` — incident-queue stale-entry handling (same modules, not batched here).
- **System doc:** `docs/systems/agent-incidents.md` — the durable contract for this change.
- **Schema:** `agents/schemas/agent-incident-state.schema.json`
- **Parser:** `agents/lib/incident_state.py`
- **Queue:** `agents/lib/incident_queue.py`
- **Archiver:** `scripts/ops/archive_incident_state.py`
- **Prior work:** task `75ec1c8c` / PR 214 — the original schema unification this extends.
