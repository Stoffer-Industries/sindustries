# Contributing

## Working model

This repo uses a **spec-first** workflow for any non-trivial change, plus a strict **dev vs prodlike** split for local work.

For non-trivial code tasks:
- no product spec is required
- create or update a tech design in `docs/specs/` before implementation starts when the task changes security posture, service boundaries, data ownership, migrations, cross-service APIs, or significant internal architecture
- record the tech design path in the task
- task notes are not a substitute for a needed tech design

See [`docs/CONVENTIONS.md`](docs/CONVENTIONS.md) for the full doc taxonomy: tech designs, system docs, app specs, and their lifecycle. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for repo-level architecture principles, service boundaries, and ownership rules.

## Environment rules

### Dev is for implementation
Use the `dev` stack for active coding, inner-loop testing, and normal local iteration.

- API: `http://localhost:4000/api/v1`
- App: `http://localhost:5173`
- Postgres: `localhost:6432` (`sindustries_dev`)

Typical commands:

```bash
make up MODE=dev
make test
```

### Prodlike is for validation
Use the `prodlike` stack to validate behavior against the production-shaped local environment.

- API: `http://localhost:4001/api/v1`
- App: `http://localhost:5174`
- Postgres: `localhost:7432` (`sindustries_prodlike`)

Typical command:

```bash
make up MODE=prodlike
```

Use prodlike for final verification, smoke checks, and automation that should target the validation environment.

## NEVER rules

- **Never do implementation work directly on `main`.** Work on a branch and open a PR.
- **Never treat prodlike as your day-to-day dev environment.** Build and iterate in `dev`; validate in `prodlike`.
- **Never seed or reset prodlike casually.** `scripts/dev/reset-db.sh` intentionally blocks prodlike seeding to protect the validation dataset.
- **Never duplicate operational logic in ad-hoc commands when a repo script already exists.** Prefer `scripts/dev/*` and `make` wrappers.

## Non-trivial work

A change is non-trivial if it changes architecture, introduces/refactors modules, crosses service/app boundaries, materially changes behavior, or is more than a tiny isolated edit.

Before changing backend ownership, adding persistence, or wiring a new service/API boundary, check [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Architecture principles belong there; task notes, PR comments, and agent workflow docs may reference them but are not the canonical source.

For non-trivial work:

1. Pass a clarification gate
   - Ask questions if needed, or explicitly note why no clarification is needed.
   - Record assumptions.
2. Write or update a tech design in `docs/specs/` before implementation (see [`docs/CONVENTIONS.md`](docs/CONVENTIONS.md)).
   - The tech design must map each acceptance criterion to planned verification before coding starts.
   - User-visible/app-flow ACs should plan E2E coverage where possible; if not possible, record why and name the fallback test layer.
3. Implement in small, mergeable slices.
4. Validate with the right tests/checks and note any manual verification.
5. Capture rollback, mitigation, or follow-up notes if risk remains.

## Audit findings and follow-up tasks

Weekly repo audits are the ledger for technical findings.

- Code-garden-safe findings stay in the code-garden lane and are marked done by the code-garden PR link.
- Important findings that are not code-garden-safe should become tracked tasks during the audit when the follow-up is clear.
- Use `code` tasks for non-functional/security/refactor/migration/service-boundary work with no new product capability.
- Use `feature` tasks for new product/user capability or behavior requiring product scope.
- Use `research` tasks when the right implementation path is not known yet.
- The audit finding line should link the task while work is pending, then the implementation PR when fixed.

This keeps traceability as: `audit finding → task → tech design when needed → PR → audit marked done`.

## Validation expectations

Before opening or merging a PR, run the most relevant checks for the change.

Common commands:

```bash
make test
make test-api
make test-app
make test-website
make test-e2e
make test-all
```

`make test-all` is a local convenience target that runs `make test-api`,
`make test-website`, `make test-app` and `make test-e2e` (Tasks/Budget
APIs, website, Tasks app + e2e); it is not a full local parity with CI.
`make test` runs `make test-api`, `make test-app` and `make test-e2e`.
Mission Control, the content scheduler, GymTrack, MCP, and agent
verification run from their own workspaces or under CI (listed below).
`infra/cloud/scripts/tests/local-test-commands.test.sh` asserts that the
commands listed here are the targets the Makefile defines, that every
prerequisite of `make test-all` is listed here, and that the two
sentences above name exactly the commands the Makefile runs — so the
documented local surface cannot drift away from the executable one.

CI currently covers:
- `services/tasks-api` unit + DB integration tests (`tasks-api-tests`), plus a ratcheting TypeScript compiler gate (`typecheck:gate`, see below)
- `services/budget-api` unit tests (`budget-api-unit` job also runs `packages/budget-domain` test + typecheck and `apps/budget-mobile` typecheck), a ratcheting TypeScript compiler gate (`typecheck:gate`, see below), plus DB integration tests (`budget-api-db-integration` job runs the ownership-contract suite against real Postgres; previously ran with mocked Prisma — see W38 audit F4 for the historical gap)
- `services/content-scheduler-api` vitest (unit) (`content-scheduler-api-tests`), a ratcheting TypeScript compiler gate (`typecheck:gate`, see below), plus `content-scheduler-api-db-integration` (real Postgres; proves the thread-publish claim/journal atomicity the unit suite could not exercise while Prisma was mocked — see W42 audit F2)
- `services/gymtrack-mcp` tests (`gymtrack-mcp-tests`)
- `apps/tasks` unit/component tests + Playwright e2e (UI + API + DB) (`tasks-app-tests`, `tasks-app-e2e`)
- `apps/website` unit tests + build (`website-app-tests`)
- `apps/mission-control` tests (`mission-control-tests`)
- `apps/gymtrack` tests (`gymtrack-tests`)
- Python workflow tests (`python-workflow-tests`; `agents/workflows/` Python packages) + `cto-craft-tweet-drafts-tests`
- Rust workflow tests + clippy (`feature-task-workflow-tests`, `feature-task-clippy`; `agents/workflows/feature-task`)
- Ash verifier tests (`ash-tests`)
- OpenTelemetry Node package unit tests (`otel-node-tests`)
- Shared service authenticator package unit tests (`service-auth-tests`; `packages/service-auth`)
- Design system sync (`design-system-sync`)
- `frontend-design-system-lint` (the frontend `@shadcn/lint` design-system lint wiring and its unit tests)
- `no-absolute-paths-lint` (the repo lint that fails on hard-coded absolute paths such as `~/` or `/Users/<name>/`; its scanned roots and opt-outs are documented under *Path-lint scope* below)
- `typecheck-gate-tests` (self-test for `scripts/typecheck-gate.mjs`, the tool the three service gates above run)
- `egress-window-read-tool-tests` (the egress measurement-window read tool: `scripts/read-neon-egress-window.mjs` derives the ruled window from the measurement record's own ruled-window block and refuses a `--from`/`--to` that disagrees with it, so the window an operator reads is the window the record states instead of a hand-passed command line; its unit tests are `scripts/test/read-neon-egress-window.test.mjs`, which need no network and no credential)
- `infra-cloud-bootstrap-staging-tests` (the `infra/cloud` contract-test suite, all under `infra/cloud/scripts/tests/`: `bootstrap-staging.test.sh`, `bootstrap-platform.test.sh` — the shared, environment-aware bootstrap contract (task fb1240c0, Slice B): the production app name comes from the environment manifest, the production secrets go through the shared provisioner, a staging value is refused before anything is created, and the production deploy is gated twice — `retired-staging-apps.test.sh`, `fly-toml-context.test.sh`, `package-json-no-pnpm-pin.test.sh`, `mission-control-deploy-fixtures.test.sh`, `mint-clerk-session-jwt.test.sh`, `fly-deploy-trigger-paths.test.sh`, `ci-deployment-gates.test.sh`, `local-test-commands.test.sh`, `no-absolute-paths-scope.test.sh`, `budget-mobile-ota-inputs.test.sh`, `ci-job-script-inventory.test.sh` and `staging-on-demand-production-guard.test.sh` (task 39b79a40: the staging platform may be started only by explicit lifecycle workflows, the retired staging health-probe must not be recreated, and production probe facts/deployment paths remain present))
- `health-probe-tests` (health-probe unit tests plus the observability contract tests, all under `infra/cloud/scripts/tests/`: `observability-provisioning.test.sh` — the observability provisioning contract — `observability-bootstrap.test.sh` — the bootstrap / evidence / failure-inject contract — and `observability-drill-docs.test.sh` — the failure-drill refusal contract: the service-scoped drills refuse, so the operator docs must not hand the on-call engineer a command that exits 1)
- `gh-with-agent-token-tests` (per-agent GitHub identity shim, `infra/cloud/bin` deploy/status/rollback contracts, cloud staging workflow and failure-drill harnesses, stable-hostname verification harness, the workflow shell-syntax contract test `tests/cloud/tests/check-workflow-shell-syntax.test.mjs` — every `run:` block in every workflow is parsed by bash, so a shell syntax error in a deploy step fails on the PR that introduced it — the Vercel production promotion scope contract test `tests/cloud/tests/check-vercel-production-promotion-scope.test.mjs`, which asserts that the production promotion resolves the candidate in the explicit `$VERCEL_ORG_ID` team scope rather than the token's default scope, and the production deploy contract check `tests/cloud/scripts/check-production-deploy-contract.mjs` with its sentinel test `tests/cloud/tests/check-production-deploy-contract.test.mjs` — the production deploy path reads its app names, secret source names and hostnames from the environment manifest and the hostname matrix, and the checker proves the two production workflows still agree with them, so a workflow that deploys the shared staging Fly config, drops a source name, or renames a deploy gate fails on the PR that introduced it — and the production provisioning state check `tests/cloud/scripts/check-production-provisioning-state.mjs` with its sentinel test `tests/cloud/tests/check-production-provisioning-state.test.mjs` — the production provisioning state had no capture path in the repository, so the Slice D live read-back was prose; the checker decides, per gate, whether the step is met and names the owner of the step that is not, so an unreadable provider is an open gate rather than a silently skipped one, and its DNS gates are bound to the hostname matrix so the AC3 read-back can be proved rather than described; every gate is bound to the environment manifest for the facts it compares against, and a gate whose expectation set is empty fails rather than passing vacuously — and the capture's own contract test `tests/cloud/tests/capture-production-provisioning-state.test.mjs`, which proves the Fly secret-inventory read can go red: the read reaches the Machines API because Fly's GraphQL API answers `secrets: []` for an app that does carry secrets, and an inventory that could not be read must be reported as unreadable rather than as an app with no secrets — the same test proves the deployed probe-cadence read can go red: only the two cadence variables are read out of the deployed environment and every other environment value is dropped at the read, an environment that could not be read is reported as unreadable rather than as an app with no cadence, and Machines that disagree on a value are reported as a conflict rather than a winner — and the operator evidence template contract test `tests/cloud/tests/production-operator-evidence-template.test.mjs`, which proves the blank record the operator fills in names exactly the surfaces the checker compares against — so a read-back can no longer be rejected for guessing a surface string — and that a blank template closes nothing: the five operator obligations stay open and the spend-limit ordering gate still fails while production is exposed)
- `gog-cli-tests` (the `agents/lib` gog CLI wrapper shim and its direct-egress behaviour)
- `offline-contract-tests` (the offline contract tests no other job runs: the Express body-parser limit guard `scripts/test/express-body-limits.test.mjs` (task 1cbf0b19: every shipped Express service must set an explicit, VALID body-parser limit, because GHSA-v422-hmwv-36x6 makes body-parser silently disable size enforcement for an invalid limit), the PR opener identity guard `agents/skills/dev/pr-open/tests/test_assert_opener_identity.sh`, the PR reviewer capability + domain guard `agents/skills/dev/pr-open/tests/test_assert_reviewer_capability.sh` (task 36c77c05: a requested reviewer must hold the live repo permission for its role, a blocking reviewer must be domain-relevant to the changed paths, and the request set must contain a permission-capable blocking reviewer who is not the opener), the PR open entry-point guard `agents/skills/dev/pr-open/tests/test_open_pr.sh` (the single sanctioned PR-create path: every step fails closed, so an unresolvable or empty changed-path set is refused with the failed resolutions named, and a PR that GitHub records no requested reviewer for is closed instead of left open), plus the four cloud-database checks under `scripts/cloud/database/tests/`: `common.test.sh`, `manifest-constraints.test.sh`, `restore-result-dir.test.sh` and `schema-presence.test.sh`, plus the production-cutover suites `infra/cloud/cutover/tests/cutover-core.test.mjs`, `tests/cloud/tests/production-cutover-probes.test.mjs` and `scripts/cloud/cutover/tests/cutover-harness.test.sh` — no production credentials, no live database, no network egress)
- `gitleaks` secret scan (blocking — the pinned gitleaks CLI, so no licence and no organisation credential is required; the job scans both the pull-request change and the complete tracked tree through `infra/cloud/scripts/run-secret-scan.sh`; the contract test `infra/cloud/scripts/tests/secret-scan-enforcement.test.sh` proves a synthetic secret fails the change, tree and history scopes, that a scanner setup failure is visible rather than swallowed, and that a clean tree passes)
- `secret-scan-pr-body` secret scan (blocking on `pull_request` events, reported as skipped on a push or merge_group run — the `gitleaks` job above never reads a PR's description text, only the change and the tracked tree; this job scans the rendered `github.event.pull_request.body` through the same pinned gitleaks CLI, the same shared config, and the same shared entrypoint via `infra/cloud/scripts/run-secret-scan.sh --file`, so a secret pasted into a PR body fails the PR that introduced it; the mechanical AC-evidence gate in `agents/workflows/feature-task/src/ac_parsing.rs` (`ac_claims_pr_body_content`) refuses a generic CI-job citation for an AC that claims the PR body itself is credential-free and requires citing this job by name)

The full published history is scanned separately by `.github/workflows/secret-scan-history.yml` on a weekly schedule and on manual dispatch. It uses the same pinned installer and shared entrypoint, publishes a metadata-only report, and is an alerting surface rather than a merge-gate input. The per-finding triage record is `docs/runbooks/secret-scan-triage.md`.
- `changes` (detect deployment changes — computes which deployable surfaces a PR touches; a required input to the `merge-gate` job)
- `eas-update-production` (mobile OTA publishing; the job's display name is `EAS update on main`)

Every job listed above except `eas-update-production` is an input to the
`merge-gate` job in `.github/workflows/ci.yml`, which gates the deployment
jobs. `eas-update-production` is itself a deployment job: it runs *after* the
gate passes (`needs: [changes, merge-gate]`).

Each entry above names its job id so the inventory can be checked against
`merge-gate.needs` mechanically. `infra/cloud/scripts/tests/ci-deployment-gates.test.sh`
asserts that every merge-gate input is listed here and that no listed id is
missing from `ci.yml`, so a new or renamed required job has to be documented
in the same change that adds or renames it. The same test asserts the
converse as well: a job id named here that the gate does not require is
reported too — `merge-gate` itself and `eas-update-production` (the one
deployment job that runs after the gate) are the only exceptions — so the
sentence above cannot drift away from the executable gate.

Those exception ids are the only ones the check exempts, and the test
asserts that this paragraph and the check exempt exactly the same ids, so
neither can drift away from the other.

The contract tests the CI jobs run are listed by file name in the inventory
above. `infra/cloud/scripts/tests/ci-job-script-inventory.test.sh` asserts
those lists against the jobs' own run steps, in both directions and for every
job that runs a contract test, so a contract test added to a job has to be
documented in the same change, and a documented contract test that the job
does not run is reported rather than assumed.

The same test also guards the contract-test directory itself: every
`*.test.sh` file in `infra/cloud/scripts/tests/` must be run by some CI job
in `.github/workflows/ci.yml`, and every script a job runs from that
directory must exist. A contract test that no job executes asserts nothing,
so adding one without wiring it into CI fails the gate instead of silently
never running.

The same test now holds that rule across every contract test in the
repository, not across a list of directories. A contract test here is a shell
test (`*.test.sh` or `test_*.sh`) or an mjs test (`*.test.mjs`); the test
derives the set from the working tree, so a contract test added to a
directory it has never seen is covered the moment it lands. TypeScript and
Python tests are unit tests with their own CI suites, and are out of scope
for this guard.

A contract test counts as run by CI only when a workflow step actually runs
it: as a `bash <file>` or `node --test <file>` argument, as a glob one of
those runners expands (`node --test scripts/*.test.mjs`), or through an npm
script whose command runs one — `npm test --workspace @sindustries/design-tokens`
runs `packages/design-tokens/scripts/pen-document.test.mjs` and
`packages/design-tokens/scripts/pen-refs.test.mjs` without either path
appearing in a run step. A file a workflow only mentions — a shellcheck
target, for example — is linted, not run, and does not count.

The contract tests that no workflow runs are recorded under *Contract tests
not run by CI* below. The test asserts that record against the files on
disk, against the workflows' run steps, and against the recorded list in
both directions, so it cannot grow silently, and so a contract test that
later gets wired into CI is reported as a stale record rather than left
behind.

Cross-package / domain checks (now invoked by `budget-api-unit`):
- `packages/budget-domain` test + typecheck scripts (`packages/budget-domain/package.json`)
- `packages/service-auth` test script (`packages/service-auth/package.json`), run by the `service-auth-tests` job
- `apps/budget-mobile` typecheck (`apps/budget-mobile/package.json`)

Closed: see `docs/repo-audits/2026-W38.md` F4 and PR #673.

### Contract tests not run by CI

These contract tests exist on disk but no CI workflow executes them, so they
assert nothing in the merge gate. They are listed here so the gap stays
visible, and so a new contract test that no job runs fails the gate instead
of joining them silently.

- `scripts/ops/tests/sync-agent-definitions.test.sh` — the agent-definition sync check; no CI workflow runs it
- `scripts/test/build-tailwind-theme.test.mjs` — the Tailwind theme build check; no CI job runs it
- `scripts/test/check-no-legacy-approval-marker.test.mjs` — the legacy approval-marker check; no CI job runs it
- `tests/cloud/tests/check-cors-origin-matrix.test.mjs` — the stable-hostname CORS matrix check (task 5cb4a8fe slice 2); no CI job runs it
- `tests/cloud/tests/check-deploy-workflow-stable-hostname.test.mjs` — the deploy-workflow hostname check (task 5cb4a8fe slice 3); no CI job runs it
- `tests/cloud/tests/check-stable-url-fallbacks.test.mjs` — the provider-URL fallback check (task 5cb4a8fe slice 4); no CI job runs it
- `tests/cloud/tests/staging-db-migration-failure-drill.test.sh` — the staging database migration failure drill; it needs a live database, so it runs from the root `test:cloud-db` script rather than from CI

### Backend TypeScript compiler gate

`services/{tasks-api,budget-api,content-scheduler-api}` each carry a committed `typecheck-baseline.json` that CI compares the current `tsc --noEmit` output against (`npm run typecheck:gate --workspace services/<name>`). The gate can only shrink debt or stay flat — it fails on either a rising diagnostic count or a new/grown diagnostic that the baseline doesn't already cover, even when the total stays the same. See `docs/specs/backend-typecheck-gate-tech-design.md` for the full rationale.

- **Check locally before pushing:** `npm run typecheck:gate --workspace services/<name>` (needs `npm run prisma:generate --workspace services/<name>` first).
- **Pay down debt:** fix diagnostics, then regenerate that service's baseline deliberately — `npm run typecheck:baseline --workspace services/<name>` — and commit the diff. Never hand-edit `typecheck-baseline.json`; the regenerate command is the only way it should change, so the PR diff is always a real measurement.
- **Never suppress to pass:** `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, or enabling `strict` wholesale are all out of scope for this gate — see Decision 6 of the tech design. If a diagnostic can't be fixed yet, it stays in the baseline as counted, visible debt.
- A TypeScript version bump can shift diagnostics; the gate hard-fails on a `tscVersion` mismatch between the baseline and the `tsc` actually run, forcing a deliberate baseline regenerate in the same PR as the bump.
- The gate validates that `totalDiagnostics` equals the sum of the committed fingerprint counts and that the service's `typecheck` script still invokes `tsc --noEmit`; malformed metadata cannot silently weaken it.
- Exit codes: `0` = within baseline/baseline written, `1` = ratchet or baseline violation, `2` = invocation/toolchain/environment failure (including missing generated Prisma clients or a TypeScript version mismatch).

### Path-lint scope

The `no-absolute-paths-lint` job runs `scripts/check-no-absolute-paths.mjs`,
which scans a fixed set of roots and skips a fixed set of paths. Both lists
live in the script, and both are documented here so a contributor can tell
what the lint actually covers.
`infra/cloud/scripts/tests/no-absolute-paths-scope.test.sh` asserts that both
lists below match the script's own configuration in both directions, that
every opt-out sits under a scanned root, and that the CI step invokes the lint
with the documented roots. The documented scope therefore cannot drift away
from the executable one.

Scanned roots: `apps`, `services`, `packages`, `agents/workflows`, `agents/lib`, `scripts`.

Opted out of the scan: `agents/workflows/feature-task/src` — the Rust workflow
monolith, whose test fixtures and log strings ship hard-coded paths;
`scripts/check-no-absolute-paths.mjs` — the guard's own source, which documents
the path shapes it detects; and `scripts/test/check-no-absolute-paths.test.mjs`
— its unit test, whose fixtures are those same shapes.

The two skip mechanisms are not interchangeable. The basename list
(node_modules, dist, build, target, coverage, and the rest of the set) names
DIRECTORIES the lint never descends into and is matched against directories
only — a source FILE that happens to carry one of those names is ordinary
source and is scanned. The path-prefixed list above is matched against the
repo-root-relative path and is the only mechanism that can exempt an
individual file (a fixture file has no directory of its own to opt out).

## System spec maintenance

`docs/systems/` contains durable system specs that describe how shipped features work. These must stay in sync with the code.

**Every commit that changes observable system behaviour must update the relevant `docs/systems/<file>.md`** — or include a `[no-system-spec-change] <reason>` justification in the PR body or task comment explaining why no update is needed.

What counts as observable system behaviour: state transitions, gate logic, comment tag contracts, API response shapes, agent orchestration protocols, cron schedules, and permission boundaries.

What does not require a system spec update: internal refactors with no externally visible behaviour change, test-only changes, documentation-only changes, and build/tooling changes.

If no `docs/systems/` file yet covers the area you're changing, create one. Use `agents/skills/dev/system-spec/SKILL.md` as a guide.

**This rule applies to agents and humans equally.** Failing to update the system spec when shipping behaviour changes is a DoD violation.

## Pull request standards

1. Code review feedback belongs on the GitHub PR.
2. Task acceptance criteria belong to the task.
3. Each PR must reference the task.
4. Each PR must make it easy to trace the implementation scope it represents.
5. Each PR must state which ACs it covers and which ACs remain outside that PR, if any.
6. The PR summary must include the ACs relevant to that PR.
7. Tom should not review code until all required checks are passing.
8. Every AC covered by that PR needs at least one E2E test, unless explicitly marked not possible with a reason.
9. If the PR changes user-visible behaviour in an app, `apps/<app>/SPEC.md` must be updated to reflect it.
10. The PR should be assigned to **`Stoff81`** for review once ready.

## Commit message standard

Use a simple conventional format:

`type(scope): short summary`

Examples:
- `feat(tasks): add tag filter to header`
- `fix(tasks): restore scroll position after save`
- `docs(contributing): clarify review requirements`

Preferred types:
- `feat`
- `fix`
- `docs`
- `refactor`
- `test`
- `chore`

Commits should be meaningful, reviewable slices.
Avoid vague messages like `wip`, `misc`, `fix`, or `stuff`.

## Lockfile ownership

The repository tracks seven lockfiles. Each tracked lockfile has exactly one owner and one frozen install path, and a dependency change goes through that path so a fresh checkout resolves the same dependency graph.

| Lockfile | Owning workspace | Package manager | Authoritative | Frozen install path |
| --- | --- | --- | --- | --- |
| `package-lock.json` | repo root — npm workspaces `apps/*`, `packages/*`, `services/*`, `infra/cloud/observability/health-probe` | npm | yes | `npm ci` from the repo root |
| `agents/ash/package-lock.json` | `agents/ash` (standalone — not a root workspace) | npm | yes | `npm ci --prefix agents/ash` |
| `agents/workflows/cto-craft-tweet-drafts/uv.lock` | `agents/workflows/cto-craft-tweet-drafts` | uv | yes | `uv sync --frozen --extra dev` |
| `apps/website/package-lock.json` | `apps/website` | npm | no — the root lock already covers it | none |
| `packages/otel-node/package-lock.json` | `packages/otel-node` | npm | no — the root lock already covers it | none |
| `services/tasks-api/package-lock.json` | `services/tasks-api` | npm | no — the root lock already covers it | none |
| `agents/ash/pnpm-lock.yaml` | `agents/ash` | pnpm | no — no pnpm install path exists | none |

Evidence for each row:

- The root `package-lock.json` is the npm workspace lock: the root manifest declares `workspaces` as `apps/*`, `packages/*`, `services/*`, `infra/cloud/observability/health-probe`, and the node CI jobs install with `npm ci` from the repo root.
- `agents/ash` falls outside the root `workspaces` globs, so it installs on its own lock: that CI job caches `agents/ash/package-lock.json` and runs `npm ci --prefix agents/ash`.
- The python workflow installs with `uv sync --frozen --extra dev` in `agents/workflows/cto-craft-tweet-drafts`, so `uv.lock` is that workspace's source of truth.
- The three workspace-local npm locks above sit in directories the root `workspaces` globs already cover, so the root install is the only path that resolves their dependencies; no CI job installs from those directories.
- No workflow runs a pnpm install, and CI asserts the repository is npm-only (`infra/cloud/scripts/tests/package-json-no-pnpm-pin.test.sh`). The tracked `pnpm-lock.yaml` file is therefore consumed by no install path. The second tracked file, `services/tasks-api/pnpm-lock.yaml`, was deleted on 2027-01-02 (PR #1363): it recorded `proxy-addr` 2.0.7 and `body-parser` 1.20.6 — the exact versions AC1 and AC4 exist to eliminate — while resolving from no install path, and npm `overrides` do not apply to pnpm, so it could never carry the pins.

Rules:

- Change the manifest, then regenerate the lock through the frozen install path above — never hand-edit a lockfile.
- Do not add a workspace-local npm lock for a directory the root `workspaces` globs already cover.
- Do not regenerate the tracked `pnpm-lock.yaml` file, and do not introduce a pnpm install path. If a workspace needs a package manager other than npm or uv, raise it as a task instead of wiring a second install path silently.

## Repo conventions

- `apps/` for user-facing runnable app surfaces
- `services/` for backend APIs, workers, and processes
- `packages/` for shared libraries, types, and config
- `infra/` for deployment/runtime/infrastructure config
- `docs/` for architecture principles, system docs, specs, and decision records
