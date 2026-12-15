# tasks-api: refuse a production deploy with no version signal

**Task:** `a40542a6-b868-4224-bb4e-54b7c31a7cc6` — 💻 tasks-api: refuse a production deploy with no version signal (the guard that did not fire)
**Type:** `code` · **Priority:** high · **Status at design time:** `open`, assignee Rowan, approvals `tech_design` (Quinn) / `qa_agent` (Ash) / `accepted` (Tom) all pending
**Sibling task (NOT folded in):** `564fbe70` — the `/api/v1/health` duplicate route. It shares the incident and the hold window but not the code.

---

## Product intent summary

`GIT_COMMIT_SHA` is the platform's only build-identity signal. Every HTTP service exposes it on `/health` as `version`. A deploy that injects no SHA produces an image whose `/health` reports `"version": null` — detectable after the fact, but nothing prevents it.

On 2026-12-15 a production deploy built the tasks-api image from a **non-git export directory** (`/Volumes/WD1/worktrees/rowan/eas-build-7`, files dated 2026-12-08, about a week older than `main`). The image lacked the compact `workflow-projection` route, PR #1233's id clause, and the bounded-summary refactor. Every agent's queue then read as EMPTY rather than failing (`taskProjectionOmissionCount = 50`, `actionableTaskCount = 0`), so the symptom was invisible to exactly the lanes that had work. The stale image stayed in front of production for ~7 hours.

Incident: `tasks-api-production-serving-stale-non-git-export-image-2026-12-15` (resolved). Runbook: `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md` in the **workspace** repo.

**The guard that did not fire.** `infra/cloud/bin/deploy` resolves `GIT_COMMIT_SHA` from the repo HEAD, but the check `fail "… refusing to deploy without a version signal"` sits **inside** `if [[ -n "$GIT_COMMIT_SHA" ]]`. A non-git directory resolves no SHA, so the whole block is skipped and the deploy proceeds with no version signal injected. The guard can therefore fire for a **malformed** signal, never for a **missing** one — the exact inverse of what its message claims.

**This design makes the missing-signal refusal reachable, proves it with a test that would fail without the fix, and makes the production smoke check compare the served build identity to the intended commit.**

---

## Delivery coordinates

| | |
|---|---|
| Repo | `Stoffer-Industries/sindustries` |
| Branch | `task-a40542a6-tasks-api-deploy-version-signal-guard` |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-a40542a6-deploy-version-signal-guard` |
| Base | `origin/main` @ `b93ebd70` |
| Design doc | `docs/specs/tasks-api-deploy-version-signal-guard-tech-design.md` (on the branch) |
| Cross-repo (AC4 runbook) | `Stoffer-Industries/workspace` → `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md` |
| `.openclaw` changes | none |

---

## The defect, exactly as it stands

`infra/cloud/bin/deploy:223-249` (verbatim at `b93ebd70`):

```bash
GIT_COMMIT_SHA=""
if [[ -n "$IMAGE" ]]; then
  GIT_COMMIT_SHA="${IMAGE##*:}"
else
  if command -v git >/dev/null 2>&1 && git -C "$REPO_ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    if [[ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]]; then
      fail "working tree is dirty; commit or stash changes before deploying local source so GIT_COMMIT_SHA identifies the exact image contents" 2
    fi
    GIT_COMMIT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
  fi
fi
if [[ -n "$GIT_COMMIT_SHA" ]]; then          # <-- a non-git tree never enters this branch
  if [[ ! "$GIT_COMMIT_SHA" =~ ^[0-9a-f]{7,64}$ ]]; then
    fail "resolved GIT_COMMIT_SHA '$GIT_COMMIT_SHA' is not a valid hex SHA; refusing to deploy without a version signal" 1
  fi
  info "deploying with GIT_COMMIT_SHA=$GIT_COMMIT_SHA"
fi
```

Two consequences, both verified in the repo:

1. **A missing signal is silently accepted.** `GIT_COMMIT_SHA` stays empty, the whole guard block is skipped, and `DEPLOY_ARGS` never gains `--env GIT_COMMIT_SHA=` (`deploy:251-254` guards that append on `-n`). The deployed image reports `"version": null`.
2. **The dirty-worktree refusal is a *different* class of failure from the version-signal refusal** even though both are "this source cannot produce a trustworthy identity" failures. The dirty-worktree case is exit 2 (preflight); the malformed-SHA case is exit 1 (usage). This asymmetry is preserved deliberately below.

`REPO_ROOT` is derived from the script's own location (`deploy:51-55`): `$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)`, with a `git rev-parse --show-toplevel` refinement only when `$REPO_ROOT/.git` is a **directory** (so a git *worktree*, whose `.git` is a file, keeps the walked path). A script copied into a non-git export directory therefore resolves `REPO_ROOT` to that export directory — and `git -C "$REPO_ROOT" rev-parse --git-dir` fails there, which is exactly the incident's shape.

### The BEFORE behaviour, reproduced against the real script

Lox's evidence on the task simulated the script's logic. This design reproduces it by **running the actual script** against a real non-git export, so the evidence is the deployed command, not a paraphrase.

```bash
# build the incident's shape: a NON-GIT EXPORT DIRECTORY
git archive HEAD -- infra/cloud | tar -x -C "$TMP/export"
# $TMP/export is not a git tree:
#   $ git -C "$TMP/export" rev-parse --git-dir
#   fatal: not a git repository (or any parent up to mount point /Volumes)

cd "$TMP/export"
PATH="$TMP/bin:$PATH" FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true \
  FLY_LOG="$TMP/fly.log" bash infra/cloud/bin/deploy tasks-api
```

**Result at `b93ebd70` (BEFORE the change):**

```
exit code: 0
INVOKED: config validate --config infra/cloud/fly/platform.staging.fly.toml
INVOKED: apps list --json
INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml --strategy canary --wait-timeout 600
INVOKED: releases --app sindustries-platform-staging --json
...
VERSION SIGNAL: ABSENT — the deploy command carried no GIT_COMMIT_SHA
```

The deploy **succeeded** (exit 0) and the `flyctl deploy` invocation carries **no `--env GIT_COMMIT_SHA=`**. Nothing complained. This is AC4's "before" half, and it is reproducible with the command above.

(The reproduction stubs `flyctl`/`curl` exactly as `infra/cloud/bin/tests/deploy.test.sh` does; the stub's `logs` output supplies the worker startup line so the script's 60-second log wait is not spent.)

---

## Decision: make the missing-signal refusal reachable

Restructure the guard so the **absence** of a signal is a first-class failure. Minimal diff, at the same place in the script:

```bash
# AC1 (task a40542a6): the refusal must be reachable for a MISSING
# signal, not only for a malformed one. This check used to live inside
# `if [[ -n "$GIT_COMMIT_SHA" ]]`, so a build context that resolves no
# SHA at all (a non-git export directory — the shape of the
# 2026-12-15 stale-image incident) skipped the guard entirely and
# deployed with no version signal injected.
if [[ -z "$GIT_COMMIT_SHA" ]]; then
  fail "could not resolve a version signal (GIT_COMMIT_SHA) from the build context '$REPO_ROOT': it is not a git tree; refusing to deploy without a version signal" 2
fi
if [[ ! "$GIT_COMMIT_SHA" =~ ^[0-9a-f]{7,64}$ ]]; then
  fail "resolved GIT_COMMIT_SHA '$GIT_COMMIT_SHA' is not a valid hex SHA; refusing to deploy without a version signal" 1
fi
info "deploying with GIT_COMMIT_SHA=$GIT_COMMIT_SHA"
```

and the now-unconditional env append:

```bash
DEPLOY_ARGS+=( --env "GIT_COMMIT_SHA=$GIT_COMMIT_SHA" )
```

### Decision 1 — exit **2** for the missing signal, and why it differs from the malformed signal's exit 1

The script's own header defines the exit-code contract: `1 = invalid usage (bad service, missing --image, etc.)`, `2 = preflight failed (flyctl missing, FLY_API_TOKEN missing, app missing)`, `3 = fly deploy / canary failed`, `4 = post-deploy smoke check failed`.

- A **missing** version signal is not a usage error — the command line was perfectly valid. It is a preflight failure: *this source cannot produce a trustworthy identity*. The closest existing analogue is the dirty-worktree refusal, which is the same class of failure and already exits **2**. The new case follows it.
- The **malformed** signal keeps exit **1**. Changing it would alter an existing contract for no requirement, and the malformed case *is* arguably a caller error (an image tag that is not a SHA). The asymmetry between the two adjacent failures is deliberate and is called out here because a reader will ask.

### Decision 2 — the guard stays where it is (after the preflight)

Moving the resolution earlier — before `flyctl config validate` / `apps list` — was considered and rejected. Nothing is deployed before the guard fires either way (`flyctl deploy` is the call that matters, and it is downstream), so the move would buy nothing for AC1 while changing the **error precedence** of every existing failure mode (missing `FLY_API_TOKEN`, app-not-provisioned, opt-in-not-set, dirty worktree). Minimal diff beats reordering.

### Decision 3 — the test fixture is a `git archive` export, because that is the incident's shape

The regression test must build a build context that is **not a git tree**. `git archive HEAD -- infra/cloud | tar -x -C "$TMP/export"` produces exactly that — a verbatim export of the tree with no `.git` — and it is the same mechanism the incident used. It costs ~1.7 MB and one `tar` pipe, it needs no network, and it needs no production seam.

The alternative — adding a `DEPLOY_REPO_ROOT` test-only override to `bin/deploy` — was rejected: it adds a production interface that exists only for tests, and it would let the guard be pointed at a tree the caller chose.

The export contains everything the script needs before it reaches the guard: `infra/cloud/bin/deploy`, `infra/cloud/fly/platform.fly.toml`, `infra/cloud/fly/platform.staging.overlay.toml`, and `infra/cloud/platform/*.mjs` (the renderer and its imports all live under `infra/cloud/`). Verified: the reproduction above runs the real script end-to-end from exactly this export.

### Options considered and rejected

| Option | Why rejected |
|---|---|
| Keep the guard nested; add an `else` branch inside it | An `else` on `[[ -n "$GIT_COMMIT_SHA" ]]` is the same guard with a different shape; the *nesting* is the defect. Splitting into an explicit `-z` check first makes the missing case impossible to re-nest by accident. |
| Move the resolution before the preflight | See Decision 2 — changes error precedence for every existing failure mode for no AC1 benefit. |
| Add a `DEPLOY_REPO_ROOT` override for testability | See Decision 3 — a production seam that exists only for tests. |
| Fail the deploy later, in the platform CI workflow | The incident was an **operator** deploy (`fly deploy` run by an agent session against a local export directory), not a CI deploy. A CI-only guard would not have caught it. |
| Make the guard the *only* change | AC2 and AC3 are separate criteria with separate defects. The AC2 test and the AC3 comparison are not optional extras. |

### The reversal, written down before it is needed

The change is one `if` block in one file. Reverting it is `git revert` of that commit — there is no schema change, no data migration, no persisted state, and no consumer of a new field. The `GIT_COMMIT_SHA` env var is unchanged in name, source and format; the only difference is that it is now guaranteed present.

---

## Source of truth and service boundary

- **Owner of the build-identity signal:** `infra/cloud/bin/deploy` (the operator/CI deploy entry point) is the single place that resolves and injects `GIT_COMMIT_SHA`. This design changes that one owner; it does not introduce a second source of truth.
- **Owner of the served identity:** the services themselves (`services/tasks-api/src/app.ts:95-99` and siblings) expose `process.env.GIT_COMMIT_SHA` as `version` on `/health`. Unchanged by this task.
- **Owner of the deploy contract:** `.github/workflows/deploy-production-platform.yml` (production) and `infra/cloud/bin/deploy` (staging/operator). Both are in scope here: the script (AC1/AC2) and the production workflow's smoke step (AC3).
- **Owner of the drift check:** `tests/cloud/scripts/check-production-deploy-contract.mjs` — the credential-free, network-free checker that already reads the production workflow and proves the owners still agree. AC3's static assertion belongs there, per the task AC itself.
- **No new service, route, table, queue, cron, worker or cross-service dependency** is introduced. `docs/ARCHITECTURE.md` needs no new boundary.

---

## Implementation plan

### Slice A — the drift guard (does NOT deploy; merges during the hold)

**Files (both outside the platform deploy filter):**
- `tests/cloud/scripts/check-production-deploy-contract.mjs`
- `tests/cloud/tests/check-production-deploy-contract.test.mjs`

**What it asserts (all three are TRUE at `b93ebd70`, so this slice is green the moment it lands):**

1. The production deploy step injects the intended commit: `--env GIT_COMMIT_SHA=${{ github.sha }}` is present in the production workflow's deploy step.
2. The production smoke step fetches the **root** `/health` of each surface (`URL="${origin}/health"`), not `/api/v1/health` — the identity-carrying route. This is the exact mistake the incident made three times (a POST-only route probed with GET; `origin/main` used as the witness for a deployed image; `/api/v1/health` read as *the* health route).
3. The production workflow does not reference `/api/v1/health` anywhere.

Assertions 1 and 2 are the **two inputs** AC3's comparison depends on — the intended SHA and the route that carries the served one. Pinning them now means that when Slice B's comparison lands, the inputs it reads are already guarded, and a change to either input fails CI before the comparison can silently compare the wrong thing.

**Sentinel cases.** The repo's convention for this checker is that "a checker that cannot fail asserts nothing" — the sibling `node --test` file carries sentinel cases proving the checker goes red. Slice A adds a sentinel for each new assertion.

**Why this slice can land during the hold:** `tests/**` is **not** in the platform deploy filter (verified against `.github/workflows/ci.yml:67-80`), and `ci.yml` is not in it either — the checker is already wired into CI at `ci.yml:1322-1329`, so no workflow edit is needed.

### Slice B — the fix (DEPLOYS; merges only after 2026-12-16T08:00:00Z)

**Files (all four are inside the platform deploy filter):**
- `infra/cloud/bin/deploy` — AC1 (the restructured guard).
- `infra/cloud/bin/tests/deploy.test.sh` — AC2 (the non-git regression case).
- `.github/workflows/deploy-production-platform.yml` — AC3 (the live comparison).
- `tests/cloud/scripts/check-production-deploy-contract.mjs` + `tests/cloud/tests/check-production-deploy-contract.test.mjs` — AC3 (the static assertion that the comparison exists).

**AC1 — `infra/cloud/bin/deploy`:** the restructure in "Decision: make the missing-signal refusal reachable" above. Nothing else in the script changes.

**AC2 — the regression test.** New case in `infra/cloud/bin/tests/deploy.test.sh`, modelled on case 8 (the dirty-worktree refusal, `deploy.test.sh:304-313`), with the non-git export as the fixture:

```bash
echo "test: a source deploy from a non-git build context refuses to deploy"
reset_log
NON_GIT_EXPORT="$TMP/non-git-export"
mkdir -p "$NON_GIT_EXPORT"
git -C "$REPO_ROOT" archive HEAD -- infra/cloud | tar -x -C "$NON_GIT_EXPORT"
set +e
out="$(cd "$NON_GIT_EXPORT" && PATH="$TMP/bin:$PATH" FLY_API_TOKEN=stub \
  STAGING_PLATFORM_DEPLOY_ENABLED=true FLY_LOG="$TMP/fly.log" \
  bash infra/cloud/bin/deploy tasks-api 2>&1)"
rc=$?
set -e
assert_eq "non-git source deploy exit code" "2" "$rc"
assert_log_absent "INVOKED: deploy"                       # flyctl deploy was never invoked
assert_log_contains_output "refusing to deploy without a version signal" "$out"   # names the missing signal
assert_log_contains_output "could not resolve a version signal" "$out"
```

**Why a new output-assertion helper is needed.** `assert_log_contains` and `assert_log_absent` (`deploy.test.sh:134-150`) both grep `$TMP/fly.log` — the **flyctl stub's invocation log**, not the script's output. The refusal message goes to **stderr**, so it is invisible to those helpers. AC2 explicitly requires that "the failure message names the missing version signal", so the test must assert on the captured combined output. A small `assert_log_contains_output <pattern> <text>` helper is added alongside the existing two; it must not change their behaviour, because the existing cases depend on the fly-log semantics.

**Why the assertions are not vacuous** (Ash's point on the sibling task, applied here):
- `assert_log_absent "INVOKED: deploy"` is meaningful because the stub records every `flyctl` invocation. In the BEFORE run above the same fixture **does** produce `INVOKED: deploy --config …`; after the fix it does not. The test therefore fails on the unfixed script.
- The message assertion is a substring match on the **stderr text**, so it cannot be satisfied by a log line that merely mentions `GIT_COMMIT_SHA=`.

**AC3 — the production smoke comparison.** `.github/workflows/deploy-production-platform.yml:328-331` already fetches the identity-carrying route for each of the three surfaces and **throws the body away**:

```bash
origin="$(node infra/cloud/platform/platform-environment-facts.mjs --environment production --field "apiOrigins.${surface}")"
URL="${origin}/health"
...
if curl --fail --silent --show-error --max-time 10 "$URL" >/dev/null; then
```

**No new endpoint and no new request are needed** — the change is to read the body instead of discarding it, parse `version`, and compare it to the intended commit:

```bash
body="$(curl --fail --silent --show-error --max-time 10 "$URL")" || …
served="$(printf '%s' "$body" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).version ?? ""))}catch{process.stdout.write("")}})')"
if [ "$served" != "$INTENDED_SHA" ]; then
  echo "::error::$surface served build identity '$served' does not match the intended commit '$INTENDED_SHA'"
  failed=1
fi
```

with `INTENDED_SHA="${{ github.sha }}"`.

**The staging harness already does this** — `tests/cloud/staging-workflows.mjs:725-743` computes `matchesIntent` by comparing the deployed `version` against `ctx.intentCommit` and folds it into the verdict (`allServicesMatchIntent`). Production does not. This change gives production the same rule; the two are deliberately **not** unified into one script here, because the staging harness runs under a different toolchain (`node --test` + a runner) and because the production path is inside a `workflow_call` workflow that must not gain a runtime dependency during the hold window. The static checker in Slice B pins the production rule so the two cannot drift silently.

**AC3's static half** (Slice B, same PR as the workflow change — it cannot land earlier, because the assertion is about a property the workflow only has after the change): add to `check-production-deploy-contract.mjs` an assertion that the production workflow's smoke step (a) does not discard the health body, (b) compares the parsed `version` against `github.sha`, and (c) fails when they differ. Follow the checker's existing `job.text.includes(...)` pattern and add sentinel cases to the sibling `node --test` file.

**AC4 — the evidence.** The PR body records the BEFORE and AFTER of the same command and the same fixture:

| | Command | Exit | `flyctl deploy` invoked? | Version signal |
|---|---|---|---|---|
| BEFORE (`b93ebd70`) | `cd <non-git export> && bash infra/cloud/bin/deploy tasks-api` | **0** | **yes** | **absent** |
| AFTER | identical | **2** | **no** | n/a — refused first |

and the runbook update (Slice C) is referenced.

**The PR body must name the hold window and list its files against the platform filter** (the standing convention from the existing AC1 hold on PRs #1218 / #1214). Concretely: "must not merge before 2026-12-16T08:00:00Z", plus a file-by-file deploy-trigger table. It must also state plainly that **the PR that hardens the deploy path is itself a PR that deploys** — that is not obvious from the diff and the operator needs to see it.

### Slice C — the workspace runbook (different repo; no deploy)

`Stoffer-Industries/workspace` → `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md`:

- The **Prevention** section must stop claiming the version-signal guard covers this case, and must state that a missing-signal deploy now **fails** (exit 2) instead of proceeding.
- The detection procedure is unchanged: `/health` reports `version`; a null SHA is the detectable symptom. The runbook's own detection already probes `/health` and exits non-zero on a missing SHA.

**COORDINATION — the sibling task edits the same runbook file.** Task `564fbe70`'s Slice C corrects the same runbook's parenthetical about `/api/v1/health` (its route is deleted by that task, so the parenthetical must change). Both are in the **workspace** repo, a different repository from this one, but the **same file**. The two workspace-repo PRs must be sequenced or rebased onto each other; they cannot both be open against the same file cleanly. **This is the one cross-task coordination item for Quinn** and is flagged again in "Risks and open questions".

---

## The deploy trigger and the hold — verified against `ci.yml`

The platform deploy trigger is **not** path-filtered on `services/`. Verified verbatim at `.github/workflows/ci.yml:67-80`:

```yaml
platform:
  - 'services/tasks-api/**'
  - 'services/budget-api/**'
  - 'services/content-scheduler-api/**'
  - 'packages/otel-node/**'
  - 'packages/budget-domain/**'
  - 'package.json'
  - 'package-lock.json'
  - 'infra/cloud/**'
  - '.github/workflows/deploy-staging-platform.yml'
  - '.github/workflows/deploy-production-platform.yml'
```

`infra/cloud/**` is in the filter, so **this task's fix site (`infra/cloud/bin/deploy`) triggers a production deploy exactly as `services/tasks-api/**` does**. The production deploy is `workflow_call`-only, invoked from `ci.yml` by the `deploy-platform-production` job gated on `needs.changes.outputs.platform == 'true'`; it also requires `github.event_name == 'push'`, `github.ref == 'refs/heads/main'` and a green `merge-gate`.

**This task must not merge before 2026-12-16T08:00:00Z** — the end of the in-flight AC1 measurement window `[2026-12-15T08:00:00Z → 2026-12-16T08:00:00Z]`. A deploy voids that window.

| File | In the platform filter? | Consequence |
|---|---|---|
| `infra/cloud/bin/deploy` | **yes** (`infra/cloud/**`) | deploys |
| `infra/cloud/bin/tests/deploy.test.sh` | **yes** (`infra/cloud/**`) | deploys |
| `.github/workflows/deploy-production-platform.yml` | **yes** (listed explicitly) | deploys |
| `tests/cloud/scripts/check-production-deploy-contract.mjs` | no | does not deploy |
| `tests/cloud/tests/check-production-deploy-contract.test.mjs` | no | does not deploy |

**Why Slice A exists.** Only the two `tests/cloud/**` files are outside the filter, and only Slice A touches them. Slice A is therefore the part of this task that can land **during** the hold — and it is not a placeholder: it pins the two inputs AC3's comparison reads (the injected intended SHA, and the identity-carrying route that is fetched).

**The hold is documented, not mechanical.** There is no merge-hold file in the repo and no hold gate in `pr_gates.rs`; the tasks API's `dependsOnIds` drives `dependencyBlocked` (a start-time block), not a merge-time hold. The established AC1 hold on PRs #1218 / #1214 has no mechanical enforcement either — the convention is a documented hold that the PR body names. The one lever that *would* be mechanical (`PRODUCTION_PLATFORM_DEPLOY_ENABLED=false`) also blocks legitimate deploys, so it is an owner decision and is not taken here.

---

## Test plan and AC-by-AC verification matrix

| AC | Requirement | Verification | Where |
|---|---|---|---|
| **AC1** | `infra/cloud/bin/deploy` refuses a source deploy that cannot resolve a version signal; the existing "refusing to deploy without a version signal" failure is reachable for a **missing** signal | `bash infra/cloud/bin/tests/deploy.test.sh` — the new non-git case asserts exit **2**, `assert_log_absent "INVOKED: deploy"`, and the message names the missing version signal. Red before the change (exit 0, `INVOKED: deploy` present — reproduced above), green after. | `infra/cloud/bin/deploy`, `infra/cloud/bin/tests/deploy.test.sh` |
| **AC2** | A regression test covers the non-git build context: non-zero exit, `flyctl deploy` not invoked, and the failure message names the missing version signal | Same test as above; the fixture is a real `git archive` export (not a simulation), and the message assertion is on captured **stderr** because the existing `assert_log_*` helpers only read the flyctl invocation log | `infra/cloud/bin/tests/deploy.test.sh` |
| **AC3** | The production deploy workflow's smoke check asserts the served `version` equals `github.sha` and fails when they differ; the assertion lives with the existing static contract check and the live smoke step uses the same comparison | (a) static: `node tests/cloud/scripts/check-production-deploy-contract.mjs` + `node --test tests/cloud/tests/check-production-deploy-contract.test.mjs` (sentinel cases prove the checker can go red); (b) live: the production smoke step compares the parsed `version` to `${{ github.sha }}` and fails the job on a mismatch or a missing `version` | `.github/workflows/deploy-production-platform.yml`, `tests/cloud/scripts/check-production-deploy-contract.mjs`, `tests/cloud/tests/check-production-deploy-contract.test.mjs` |
| **AC4** | The PR body records the before/after behaviour with evidence (exact command and exit status for a non-git build context, before and after), and the workspace runbook is updated so its Prevention section no longer claims the guard covers this case | The BEFORE half is the reproduction recorded in this design (exit 0, `flyctl deploy` invoked with no `--env GIT_COMMIT_SHA=`); the AFTER half is produced by re-running the identical command against the fixed script (exit 2, no `flyctl deploy`). The runbook change is a workspace-repo PR referenced from the body | PR body; `Stoffer-Industries/workspace` → `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md` |

**Additional (not AC-required, but designed in):**
- The existing `deploy.test.sh` cases must all still pass — in particular the source-deploy case that asserts `--env GIT_COMMIT_SHA=$HEAD_SHA`, the dirty-worktree case (exit 2), and the `:latest` refusal (exit 1).
- `bash infra/cloud/bin/tests/rollback.test.sh` and `status.test.sh` are unaffected (they do not resolve a version signal) but are run in the same CI job.
- The full `node --test tests/cloud/tests/` suite covers the static checker's sentinel cases.

---

## `.openclaw` boundary notes

None. This task does not change anything under `~/.openclaw/`. Rowan's own attention state is not part of the deliverable: the task stays assigned to Rowan as delivery owner, and `attentionOwners` stays empty until the design is approved and the Lobster promotes the task.

---

## Risks and open questions

1. **The runbook is edited by two tasks.** `564fbe70`'s Slice C and this task's Slice C both touch `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md` in the **workspace** repo. They must be sequenced (or rebased onto each other). **Question for Quinn:** which task's workspace-repo PR goes first? Recommended: this task's, since its edit is the behavioural one and `564fbe70`'s is a one-line parenthetical that can rebase onto it.
2. **A dated allow-list is not needed here.** Unlike the sibling task, no assertion in Slice A is expected to fail before the fix — all three Slice A assertions are true at `b93ebd70`. If that turns out not to hold for any of them, Slice A must NOT be merged with a suppression; the assertion is wrong and must be corrected instead.
3. **The exit-code asymmetry** (missing → 2, malformed → 1) is deliberate (Decision 1). If a caller is found that depends on exit 1 for a *missing* signal, that is a caller depending on the bug and must be updated, not accommodated.
4. **The `IMAGE` path.** With `--image`, the SHA comes from the image tag (`${IMAGE##*:}`). `deploy:144-148` already refuses `:latest` and an empty image argument. A tag like `registry/repo:` yields an empty SHA and now hits the new missing-signal refusal rather than deploying without a signal — a strict improvement, and it changes behaviour for a malformed caller. No caller in the repo does this (the test suite pins `:latest` as the refused case).
5. **The production smoke comparison is strict.** A production image whose `version` is null (the symptom of this very incident) will now **fail the deploy job** rather than pass it. That is the intent — but it means a future deploy that hits the same class of bug surfaces as a red CI job instead of a silent stale image. The failure message must name both the served and the intended SHA so the operator can act.
6. **The 60-second deploy log wait.** `deploy` tails logs for up to 60 seconds for the worker startup line. Any test that exercises the full script needs either a stub that emits that line or a shortened `SMOKE_LOG_TIMEOUT_SECONDS`. The AC2 case never reaches the post-deploy phase (the refusal is upstream), so it is unaffected — but the BEFORE reproduction in this design did need the stub, and that is recorded so the next reader is not surprised.
7. **Open question for Quinn (non-blocking).** The production deploy job currently injects `--env GIT_COMMIT_SHA=${{ github.sha }}` while the **operator** path resolves the SHA from the local HEAD. After this change the two paths cannot diverge silently, but the operator path can still deploy a commit that is **not** the one that was reviewed (a local branch). Should a follow-up task require the operator path to refuse a HEAD that is not an ancestor of `origin/main`? That is out of scope here — this task only requires that *a* version signal exists.

---

## Rollback

One `git revert` of the Slice B commit. No schema change, no migration, no persisted state, no new field, no changed env-var name or format. Reverting restores the exact `b93ebd70` behaviour, including the silent acceptance of a missing signal — which is precisely the defect, so a rollback re-opens the incident class and should be treated as an incident action, not a routine revert.

Slice A is independent of Slice B and can be reverted on its own without restoring the defect. Slice C is a documentation change in another repository and has no runtime effect.
