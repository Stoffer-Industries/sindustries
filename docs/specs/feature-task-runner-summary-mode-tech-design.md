---
status: draft
task_id: 104a9c20-f414-4745-9796-1680fe5212b8
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Tech Design — feature-task runner summary mode (a bounded stdout envelope)

## Links and scope

- Task: `104a9c20-f414-4745-9796-1680fe5212b8` — 💻 feature-task runner: add a summary mode so the envelope is not multi-megabyte
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-104a9c20-summary-mode`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-104a9c20-summary-mode`
- Base: `origin/main` @ `8e5564a0`
- Primary surfaces:
  - `agents/workflows/feature-task/run.py` — the producer; prints the whole envelope on stdout today
  - `agents/workflows/feature-task/test_run.py` — the existing suite for the runner's result classification
  - `agents/crons/prompts/task-lobsters.md` — the consumer prompt (redirects stdout to `/tmp/task-lobsters/feature.json`)
- Related:
  - PR #1166 — fixed the *consumer* (validate with `json.load`, print only the envelope fields). This design fixes the *producer* so the consumer fix stops being load-bearing.
  - `infra/runbooks/task-lobsters-feature-json-capture.md` — the capture-location runbook this change extends
  - `agents/workflows/feature-task/WORKFLOW.md` — the runner's own guide (updated on ship)
  - `agents/workflows/content-tasks/run.py` — the sibling runner; it has a `--json` flag but still prints the full `results[]`. It is **out of scope** here (content sweeps are far smaller) and is named in the follow-ups so the two runners do not drift into two different envelopes.

## Problem and product intent

`agents/workflows/feature-task/run.py` prints its entire result envelope on stdout — every swept task's full record and comment history — so the capture is ~2.8 MB and grows monotonically with task age.

Measured evidence (from the task record): `/tmp/task-lobsters/feature.json` was **2,814,105 bytes** for a 45-task sweep, and the failing consumer parse saw **exactly its first 43,772 bytes**. The `read` tool returns a *truncated prefix* of a file that size; the Task Lobsters cron parsed that prefix as if it were the whole document and reported a false "malformed JSON" runtime failure on two consecutive ticks (2026-12-08, 2026-12-09).

PR #1166 made the consumer resilient (`json.load` on the real file, print only the envelope fields). That is the right fix for the *symptom*, but it leaves the defect in place: the producer still writes a multi-megabyte document that a cron then has to slurp and parse in full, and the failure mode returns the moment any consumer reads the file with a truncating tool. The durable fix is to stop emitting the multi-megabyte document at all.

Goal: the runner's stdout is bounded and small on every sweep, whatever the task count and whatever the per-task output size; the full detail is still available, in a file, when someone needs it.

## Source of truth and ownership boundary

**Natural source of truth: the workflow/cron/skill boundary — specifically the runner's stdout contract.**

- The envelope is not domain data. It is the output of one transient process pass: `ok`, `count`, `aborted`, `abortedAfterTaskId`, `skipped`, `skippedCount`, `results[]`, `errors[]`.
- Why not an API-owned resource: there is no durable task-shaped object here that a client reads later; the sweep result is consumed within minutes of the run. Persisting it would create a second source of truth for a process result that the cron prompt already reads from the local filesystem.
- Why not a database-backed record: same reason, plus a migration and a cleanup policy for data nobody reads.
- Why not a shared package: the envelope shape is consumed by exactly one in-repo consumer (the Task Lobsters cron prompt). A shared cross-app contract would be a second definition to keep in sync for no second consumer.
- **Why the fix belongs at the producer, not in the consumer:** PR #1166 already made the consumer correct. Leaving the producer emitting an unbounded document means every *future* consumer inherits the same truncation trap. Bounding the producer is the durable boundary and it is no harder than the shim (one flag, one file write), so no interim shim is justified.
- Per-task detail (full stdout/stderr per task) is large, transient and diagnostic. Its home is a **file on the host**, reported by path — not stdout, not a database, not an API.

Data model / API contract changes: **none.** No new route, no schema change, no migration, no client change. The contract that changes is the runner's *stdout* contract, and it changes additively (new flag; default behaviour unchanged in this PR).

## Implementation plan

### 1. `agents/workflows/feature-task/run.py` — new `--summary` mode

- New flag: `--summary` (store_true). New optional flag: `--detail-out <path>` (default: `/tmp/task-lobsters/feature-detail-<pid>.json`; the parent directory is created if missing).
- In `--summary` mode, stdout carries **only** the envelope fields named in the task AC: `ok`, `count`, `aborted`, `abortedAfterTaskId`, `skipped`, `skippedCount`, `errors`.
  - `skipped` stays a list, but each skipped entry is reduced to identifying fields only (task id + reason marker), not the full record.
  - `errors` entries are reduced to task id + a **capped** message (first 500 chars) + `error` kind, so an error list of any length cannot grow stdout without bound.
  - `results` is **not** printed in summary mode. It is written to the detail file.
- Detail file: a single JSON document with the full envelope (`results[]` with each task's complete stdout/stderr, plus the full `errors[]`). Written atomically (write to `<path>.tmp`, then `os.replace`) so a reader never sees a half-written file.
- The envelope in summary mode reports the detail path and size so a consumer can find it without guessing: `detailPath`, `detailBytes`, and `summaryTruncated: true` when any error message was capped.
- **Bounded-stdout guarantee:** stdout size is a function of the *number of tasks and errors*, not of the size of their output. With a capped per-error message and a capped number of listed errors (say 50, plus `errorsCount` for the true total), stdout stays well under 100 KB for any realistic sweep. The exact caps are constants at the top of `run.py` so the test can assert the bound rather than a magic number.
- **Exit codes are unchanged:** `0` when there are no errors, `1` when there are. Summary mode changes the *size* of stdout, never the process contract. (AC2 of the task requires this; the cron prompt branches on `exit=`.)

### 2. Default behaviour in this PR: unchanged, explicitly documented

- Without `--summary`, `run.py` prints the full envelope exactly as today (same keys, same order, same `indent=2`). No consumer breaks in this PR.
- `--help` documents both modes and states, in the help text, that the full-envelope default is **deprecated**: it will become `--summary` by default in a follow-up once every in-repo consumer has been migrated (see follow-ups). This satisfies the task's AC2 wording ("the default behaviour is either unchanged or explicitly deprecated with a migration note") in the strongest form: unchanged *now*, deprecated *on the record*.
- The migration note lives in three places: the `--help` epilog, `agents/workflows/feature-task/WORKFLOW.md`, and the PR body.

### 3. `agents/crons/prompts/task-lobsters.md` — consume the summary mode in the same PR

- The runner invocation gains `--summary` and `--detail-out /tmp/task-lobsters/feature-detail.json`, so `/tmp/task-lobsters/feature.json` becomes a small summary document instead of a multi-megabyte one.
- The prompt's read steps change accordingly: read the **small** `/tmp/task-lobsters/feature.json` with the `read` tool (safe now that it is bounded), and open the detail file **only** when a specific task needs diagnosis — with `read`/`json.load` on the file, never with the truncating prefix as if it were the whole document.
- The prompt keeps PR #1166's rule ("do not parse text you read back yourself to decide the run's health") — that rule stays; it is now belt-and-braces rather than load-bearing.

### 4. Docs updated on ship

- `agents/workflows/feature-task/WORKFLOW.md` — the runner's guide gains the two modes, the detail-file location, and the deprecation note.
- `infra/runbooks/task-lobsters-feature-json-capture.md` — the capture-location runbook gains the detail file and the bounded-size expectation.
- `docs/systems/tasks.md` — only if the system doc documents the runner's output contract today; otherwise no system-doc change (the consolidation bias: this is per-workflow detail, not a cross-cutting system doc).

### 5. `.openclaw` boundary notes

- Everything in the plan above lives in this repository (`Stoffer-Industries/sindustries`). The **cron job definition** (the OpenClaw cron that runs the Task Lobsters prompt) lives outside this repo, but it only *executes* the prompt file — no cron registration change is required, because the prompt itself carries the new invocation.
- If the follow-up that flips the default requires changing the cron registration, that is an `~/.openclaw` write: it is routed to Quinn as `attentionOwners[0]` with the exact path and diff, not performed by Rowan.
- The detail file lands under `/tmp/task-lobsters/` on the cron host — host-local, not uploaded anywhere.

## Test plan with acceptance-criterion verification matrix

The runner has no user-visible UI: the "user" of this change is the cron prompt and the operator reading a capture. E2E is therefore not applicable; the fallback layer is **unit** (`python3 agents/workflows/feature-task/test_run.py`) plus **one recorded manual cron-shaped run** against the live API, cited in the PR body.

| AC | What is verified | Layer | How |
|---|---|---|---|
| AC1 | A summary mode writes the envelope fields (`ok`, `count`, `aborted`, `abortedAfterTaskId`, `skipped`, `skippedCount`, `errors`) to stdout and moves per-task detail to a separate file whose path is reported | unit | New test: run `main()` with a synthetic 120-task sweep whose per-task stdout is 64 KB each; assert stdout parses as JSON, contains exactly the envelope fields, contains **no** `results` key, and that `detailPath` points to an existing file whose parsed JSON contains the full `results[]` with the 64 KB payloads intact |
| AC1 (boundedness, same test) | Summary stdout is bounded regardless of sweep size and per-task output size | unit | Same test asserts `len(stdout) < 100_000` for the 120 × 64 KB sweep (≈ 7.7 MB of underlying output), and that the bound holds with the error-message cap applied |
| AC2 | `run.py --help` documents both modes; the default behaviour is unchanged or explicitly deprecated with a migration note | unit + doc | New test: `--help` output mentions `--summary` and the deprecation note; new test: with **no** `--summary`, stdout still contains the full `results` key and the same envelope keys as before (regression on the current behaviour) |
| AC3 | `agents/crons/prompts/task-lobsters.md` consumes the summary mode (or stays valid) | file assertion + manual | Test/assertion that the prompt's runner invocation contains `--summary` and `--detail-out`, and that the prompt's read steps reference the detail file for diagnosis; plus one manual cron-shaped run (prompt steps executed by hand against the live API) recorded in the PR body with the resulting `feature.json` byte size |
| AC4 | Tests cover summary stdout parses and stays bounded, the per-task detail file exists and parses, exit codes are unchanged, and the full-envelope mode still behaves as before | unit | New tests: detail file exists and `json.load`s; exit code `0` with no errors and `1` with an injected error, in **both** modes; full-envelope mode unchanged (same keys, same exit code); the detail file write is atomic (no `.tmp` file left behind) |
| AC5 | `agents/workflows/feature-task/test_run.py` is extended to cover the new mode and passes | unit | Same suite; CI job cited in the PR body as `testID: <job name> CI job — feature-task workflow tests` (exact job name confirmed at implementation time — see open question 3) |

### Test approach notes

- The existing suite loads `run.py` via `importlib` (`test_run.py` already does this), so the new tests follow the same loading pattern: import the module, call `main()` with patched argv and a patched task source, and capture stdout with `contextlib.redirect_stdout`.
- The synthetic sweep must not touch the live Tasks API: the new tests inject a fake task list and a fake per-task result rather than calling the real API. The one manual cron-shaped run is the only live call, and it is cited in the PR body.
- CI discovery: the suite runs under `unittest discover` (per the module docstring), so the new test file/methods are picked up without CI wiring changes.

## Open questions and risks

1. **Default flip timing.** This PR keeps the full-envelope default and marks it deprecated. Flipping the default to `--summary` is the follow-up, once every in-repo consumer is migrated and one full cron cycle has run in summary mode. *Decision needed from Quinn:* is "one cron cycle" the right bar, or do we want a fixed soak period? Proposed: flip in the follow-up PR, no flag day.
2. **Detail-file location and retention.** `/tmp/task-lobsters/feature-detail.json` is host-local and is cleared on reboot. Detail is diagnostic only — the durable evidence lives in task comments — so losing it is acceptable. Alternative: a run-scoped directory under `/Volumes/WD1/tmp/rowan/`. *Decision needed from Quinn:* confirm `/tmp/task-lobsters/` is acceptable given the cron prompt's existing convention, or prefer the WD1 scratch root for the detail file.
3. **CI job name for the evidence citation.** The AC evidence rules require the exact CI job name. The feature-task workflow suite's job name must be confirmed in the CI config before the PR body cites it (do not copy an old example).
4. **Risk — error capping hides detail.** Capping error messages at 500 chars could hide the root cause. Mitigation: the uncapped text is always in the detail file, and the summary carries the detail path; the cap only protects stdout.
5. **Risk — a second reader of the full envelope.** Any other consumer that expects `results[]` on stdout breaks when the default flips. Mitigation: the default does not flip in this PR; a repo-wide grep for consumers of this output is part of the follow-up's acceptance.
6. **Risk — the detail file grows again.** The detail file is the same multi-megabyte document, just on disk. That is intended (it is the diagnostic artifact), but the follow-up should consider per-task detail files or compression if the file becomes a disk-pressure issue. Not in scope here.
7. **Sibling runner drift.** `agents/workflows/content-tasks/run.py --json` still prints a full `results[]` envelope. It is a different runner with a different consumer, and its output is an order of magnitude smaller. Named here so the follow-up considers one shared envelope shape for both runners rather than two conventions.

## Out of scope

- Changing `agents/workflows/content-tasks/run.py`.
- Any change to the Tasks API, its schema, or the app clients.
- Flipping the default to summary mode (follow-up).
- Compressing, splitting or pruning the detail file (follow-up).
