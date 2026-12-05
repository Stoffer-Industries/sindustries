---
status: proposed
task_id: 3c004590-3e4e-4832-81be-de3236adae72
repo: Stoffer-Industries/sindustries
branch: task-3c004590-platform-migrations-in-workflow
owner: Rowan
reviewer: Quinn
---

# Run the platform schema migrations from the deploy workflow, not from Fly release_command - tech design

## Links

- Task: `3c004590-3e4e-4832-81be-de3236adae72` (Make the platform provisioner MERGE approval-credential actors instead of replacing them)
- Blocking failure this design removes: the 2026-12-05 production deploy (CI run `47515059047` attempt 1, job `145659957155`) aborted at 'Deploy (canary)' with `release_command failed running on machine d891755a113908 with exit code -1`
- Existing platform design: `docs/systems/cloud-platform.md`; rollback runbook: `docs/runbooks/platform-consolidation-rollback.md`

## Problem statement

The consolidated production platform app migrates its three schemas through a single Fly `release_command`. Fly runs that command on a throwaway release machine, destroys the machine, and `flyctl` then judges the migration by **one machine-level field** in the machine exit event.

On 2026-12-05 the Fly platform recorded a machine-level `exit_code: -1` for a release machine whose **guest** exit code was `0` and whose own log showed all three schemas migrated successfully. `flyctl` read the machine-level field, saw a non-zero code, and aborted the deploy - after the migrations had already succeeded.

Evidence (read from the Fly Machines API, not inferred from the CI log):

```json
// GET https://api.machines.dev/v1/apps/sindustries-platform-production/machines/d891755a113908/events
{"requested_stop": false, "restarting": false,
 "guest_exit_code": 0, "guest_signal": -1, "guest_error": "",
 "exit_code": -1, "signal": -1, "error": "",
 "oom_killed": false, "exited_at": "2026-12-05T19:25:20.445Z"}
```

- `guest_exit_code: 0` - the container init reported 'Main child exited normally with code: 0'; the machine log shows `[platform-migrate] all platform migrations applied`.
- `exit_code: -1` - the machine-level status Fly stored for the same machine.
- `flyctl` v0.4.102 reads the **machine-level** field: `internal/command/deploy/machines_releasecommand.go:164` -> `lastExitEvent.Request.GetExitCode()` -> `fly-go v0.9.15 machine_types.go:313` -> `mr.ExitEvent.ExitCode`.
- Control case: the staging release machine from the same sha (`82dd151ce90378`) has the identical event shape and the identical `guest_exit_code: 0`, but a machine-level `exit_code: 0`, so flyctl reported 'release_command completed successfully'. Same flyctl, same init command, same stop config, same guest size, same `auto_destroy`, same restart policy.

Ruled out with evidence: the command, the flyctl version (0.5.10 has the same exit-code logic, so a version bump does not help), config drift (`flyctl config show -a` matches the rendered `platform.fly.toml`), and OOM (`oom_killed: false`, `guest_exit_code: 0`).

**The defect is architectural, not a one-off:** migration success is decided by a status field the Fly platform controls, on a machine Fly destroys immediately after the command completes. Any future release_command deploy carries the same exposure, and each failure costs a human approval cycle because production deploys sit behind an environment gate.

## Assumptions

1. **The migration does not need to run inside the Fly release machine.** `infra/cloud/platform/platform-migrate.mjs` is a plain Node script that spawns `npm run prisma:migrate --workspace <service>` per service, reading `DATABASE_URL` from `PLATFORM_TASKS_API_DATABASE_URL`, `PLATFORM_BUDGET_API_DATABASE_URL` and `PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL`. It needs Node, the workspace dependencies (the Prisma CLI) and those three URLs - nothing that is only available inside the image.
2. **CI already holds those three URLs, from the same single source as the app secrets.** The GitHub Environment holds `PRODUCTION_{TASKS,BUDGET,CONTENT_SCHEDULER}_API_DATABASE_URL` (and the staging equivalents); `infra/cloud/platform/platform-provision-secrets.mjs` writes those same values into the app-level Fly secrets `PLATFORM_*`. One source, two destinations - so no Fly secret read (and no secret value ever leaving the runner) is needed to migrate.
3. **The databases are reachable from the runner.** They are Neon Postgres instances (one database, three schemas), already reached by the sibling secrets the deploy job provisions.
4. The Prisma CLI and its engines install cleanly in the runner (`npm ci`, as the other CI jobs already do).

## Scope

**In scope**

- Move the platform schema migration out of Fly `release_command` and into an explicit step in the platform deploy workflows, so the migration outcome is judged by the process exit code the runner sees.
- Drop `release_command` from the shared platform Fly config, for staging and production together.
- Update the guards that encode the current contract (renderer test, production deploy contract check) and the docs that describe the migration as a Fly release command.

**Out of scope**

- The other Fly apps (`tasks-api`, `budget-api`, `content-scheduler-api`) still carry their own `release_command` and the same exposure. They are separate apps with separate deploy workflows; this design changes the consolidated platform app only. Follow-up task.
- Changing the migration order, the schema set, or the migration script behaviour.
- Any change to the provisioner or the approval-credential handling that task `3c004590` already merged.
- Changing the canary strategy, the health probe, or the approval gate.

## Architecture approach

**Recommended: run the migration as an explicit workflow step, before `flyctl deploy`, and remove `release_command`.**

New step in `.github/workflows/deploy-production-platform.yml`, placed after 'Render the production Fly config' / 'Validate fly.toml' and **before** 'Deploy (canary)':

```yaml
- name: Run the platform schema migrations
  if: steps.deploy.outputs.enabled == 'true' && steps.provision.outputs.enabled == 'true'
  run: |
    set -euo pipefail
    npm ci
    npm run prisma:migrate:platform
  env:
    PLATFORM_TASKS_API_DATABASE_URL: ${{ secrets.PRODUCTION_TASKS_API_DATABASE_URL }}
    PLATFORM_BUDGET_API_DATABASE_URL: ${{ secrets.PRODUCTION_BUDGET_API_DATABASE_URL }}
    PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL: ${{ secrets.PRODUCTION_CONTENT_SCHEDULER_API_DATABASE_URL }}
```

and the mirrored step in `.github/workflows/deploy-staging-platform.yml` with the `STAGING_*` secrets.

Then remove from `infra/cloud/fly/platform.fly.toml`:

```toml
[deploy]
  strategy = 'canary'
  release_command = 'npm run prisma:migrate:platform'   # <- delete this line
```

The shared config is the only source of `release_command` for both environments: `platform.production.overlay.toml` does not own it (the renderer copies the shared `[deploy]` table into the rendered `infra/cloud/fly/platform.production.fly.toml`), so one deletion removes it from staging and production.

### Why this removes the defect

- The migration success is decided by the exit status of `npm run prisma:migrate:platform`, which the runner observes directly. No machine is created and destroyed by the platform to carry the verdict, so there is no second, platform-written exit status that can disagree with the command.
- The migration still runs **from the exact commit being deployed** - the checked-out sha carries the same Prisma schema files the image carries. The 'migrations ran against the image that is going live' property is preserved.
- Ordering is unchanged: migrations apply before the new version starts serving, which is exactly what `release_command` did (Fly runs it before the release swaps). The 'old code serving against the new schema' window is the same window as today.
- Failure semantics are unchanged and fail closed: if the migration fails, the step fails and `flyctl deploy` never starts, so the app stays on the old version.

### Alternatives considered and rejected

| Option | Why not |
| --- | --- |
| (b) Keep `release_command`, but read `guest_exit_code` from the Machines API in the workflow and treat machine-level `-1` plus guest `0` as success | Re-implements the flyctl release flow outside flyctl: needs the release machine id (flyctl does not surface it reliably), needs a Fly Machines API token in the workflow, and silently accepts `-1` for *any* failure mode, including a real migration failure the platform reported as `-1`. Higher risk than the defect it removes. |
| (c) Bump the pinned flyctl | 0.5.10 has the same `GetExitCode()` logic on the same field. Ruled out with evidence. |
| (d) Bounded retry of `flyctl deploy` on the release_command failure | Migrations are idempotent so a retry is safe, but each attempt consumes a human approval cycle (production sits behind an environment gate) and the same platform-side flake can recur on the retry. Treats the symptom and keeps the dependency. Reasonable as a one-off unblock, not as the durable fix. |

## Service boundary and data ownership

- **Data ownership does not change.** The schema owner stays the consolidated platform app; the three schemas stay `tasks_api`, `budget_api`, `content_scheduler` in the one Neon database, mapped by `infra/cloud/platform/platform-services.mjs`. The migration chain and its order are untouched.
- **The workflow becomes the component that owns 'apply schema migrations before rollout'.** It reads the URLs from the GitHub Environment, already the authoritative source of those values; the provisioner continues to publish the same values into the app-level Fly secrets. One source, two destinations - the design adds no second source of truth.
- **No new service, no new dependency, no new secret.** The step runs the same `platform-migrate.mjs` the release machine runs today.
- The Fly app keeps `[deploy] strategy = 'canary'`; only the release hook moves.

## Files to change

| File | Change |
| --- | --- |
| `.github/workflows/deploy-production-platform.yml` | New 'Run the platform schema migrations' step before 'Deploy (canary)' |
| `.github/workflows/deploy-staging-platform.yml` | Mirrored step with the `STAGING_*` secrets |
| `infra/cloud/fly/platform.fly.toml` | Remove `release_command` from `[deploy]`; update the MIGRATIONS comment block |
| `infra/cloud/platform/render-fly-config.mjs` and `infra/cloud/platform/tests/render-fly-config.test.mjs` | The test currently asserts the rendered `release_command` equals the shared one; assert instead that the rendered config has **no** `release_command`, and that the overlay still cannot fork the topology |
| `tests/cloud/scripts/check-production-deploy-contract.mjs` | `TOPOLOGY_KEYS` (line 73) no longer lists `release_command`; add an assertion that the production deploy workflow runs the migration step with the three `PLATFORM_*_DATABASE_URL` values and that the rendered config carries no `release_command` |
| `infra/cloud/platform/platform-migrate.mjs`, `infra/cloud/platform/platform-services.mjs`, `infra/cloud/platform/platform-provision-secrets.mjs` | Update the header comments that describe the script as the consolidated platform single `release_command` |
| `docs/systems/cloud-platform.md`, `docs/runbooks/production-cloud-cutover.md`, `docs/runbooks/platform-consolidation-rollback.md`, `infra/cloud/README.md` | Describe where migrations run now, in what order relative to the deploy, and what a failed migration leaves behind |

## Milestones

1. **M1 - config + workflow + guards on the branch** (`task-3c004590-platform-migrations-in-workflow`): the table above, one commit per surface, no behaviour change to the provisioner.
2. **M2 - local validation**: `node --test infra/cloud/platform/tests/` and the `tests/cloud` contract suite; `node infra/cloud/platform/platform-migrate.mjs --dry-run` against the staging URLs to prove the script runs outside the image; a staging deploy that shows the new step running and the schema unchanged afterwards.
3. **M3 - PR**: AC checklist, the evidence above, the reviewer set (`quinnstoffer`, `Stoff81`), and the deploy-impact note (a merge that touches a platform path raises a production deployment request).
4. **M4 - merge and rollout**: the next platform-touching merge raises the production deployment request; the deploy now migrates from the workflow and then deploys. That deploy also runs the AC3 live verifier ('Verify the approval credentials authenticate as their intended actor'), the step that has never executed on production.
5. **M5 - docs and follow-up**: update the runbooks; open the follow-up task for the remaining per-service apps `release_command`.

## Risks and tradeoffs

| Risk | Assessment |
| --- | --- |
| The migration runs from GitHub Actions instead of inside the Fly release machine | Accepted. The script needs Node, the Prisma CLI and three URLs - all available in the runner (assumptions 1, 2, 4). The URL values are the same ones the provisioner publishes to Fly, so the migration and the running app keep pointing at the same database. |
| The runner platform cannot run the Prisma engine | Fails **before** the deploy, not after. Strictly safer than today's failure mode (migrations applied, deploy aborted). |
| `npm ci` adds time to every platform deploy | About a minute, and the step only runs when the deploy is enabled. |
| The schema advances while the old version still serves | Unchanged from today - `release_command` also ran before the release swapped. The rollback runbook must state that a schema migration is not undone by a code rollback. |
| The migration now runs on every platform deploy, including ones with no schema change | Same as today (`prisma migrate deploy` is a no-op when there is nothing to apply), but now visible as a distinct CI step instead of hidden inside the release machine log. |
| Removing `release_command` changes the deploy contract the guards encode | Handled explicitly in the file table: the renderer test and the production deploy contract check are updated in the same change, with a new assertion that the migration step exists. |
| A human approves a deployment that still uses the old path | The currently-waiting deployment `8315090837` (sha `fb7d9879`) still uses `release_command`. If it fails the same way again that is expected and is not a regression in this design; the fix deploy is the one to approve instead. |

## Decisions needed from Quinn

1. **Approve the approach** (migrate from the workflow, drop `release_command`), or prefer (b) guest-exit-code verification or (d) a bounded retry.
2. **Where this lands.** Recommendation: same task, second PR in the `3c004590` series - AC3 live verifier cannot run until a production deploy succeeds, and the deploy path is what blocks it, so splitting it into a separate task would leave this task blocked anyway. Splitting is fine if you want a separate tech-design gate.
3. **Staging in the same change.** Recommendation: yes - the shared Fly config is one file, so leaving staging on `release_command` would leave staging on the fragile path and make the two environments diverge.
4. **Follow-up scope.** The remaining per-service apps keep their own `release_command` and the same exposure. Recommendation: a separate follow-up task, not part of this change.

## Verification for the design itself

- The design is validated against the deployed artifacts, not from the CI log alone: the machine exit event is read from the Fly Machines API, and the staging machine from the same sha is the control case.
- The claim 'CI already holds the migration URLs' is a code fact: the deploy workflow provision step maps `PRODUCTION_*_DATABASE_URL` to `PLATFORM_*_DATABASE_URL`, and `platform-services.mjs` maps `PLATFORM_*_DATABASE_URL` to the per-service `DATABASE_URL`.
