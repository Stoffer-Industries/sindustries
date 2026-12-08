# Staging on-demand runbook

Staging is an on-demand Fly window. The consolidated staging platform is stopped between intentional validation windows; production remains always-on. The retired staging health-probe app is not part of the topology.

## Production no longer waits on a staging deploy

Before task 39b79a40, `deploy-platform-production` in `.github/workflows/ci.yml` ran only after `deploy-platform-staging` succeeded on the same push to `main` — staging's own deploy was the ordering gate in front of production. That staging job no longer runs on push (staging is on-demand only, see above), so `deploy-platform-production` no longer `needs` it and no longer gates on its result: production now deploys on a green `merge-gate` alone, with **no staging validation step in front of it**.

This is intended, not a silently dropped safety check: staging validation now happens in an explicit, operator-initiated window (deploy-staging-platform.yml + cloud-staging-validate.yml) that is decoupled from the push-to-main timeline, not as a blocking precondition of a production deploy. If a change needs staging validation before it reaches production, run that window explicitly before merging, or before the merge's push-triggered production deploy completes — CI will not do it for you anymore.

## Open a deploy window

1. Confirm the change is intended for staging and that the staging database/API secrets are configured in the GitHub `staging` Environment.
2. Dispatch **Deploy platform (Fly.io staging)** from the target commit. The workflow is dispatch-only and requires `STAGING_PLATFORM_DEPLOY_ENABLED=true`.
3. The workflow renders `platform.staging.overlay.toml`, validates the config, deploys the pinned image, runs provider-hostname smoke checks, and stops Machines in an always-run cleanup.
4. Confirm the workflow summary reports the final Machine states as stopped.

Example:

```text
gh workflow run deploy-staging-platform.yml --repo Stoffer-Industries/sindustries --ref <commit>
```

A disabled opt-in must be a no-op: it must not provision secrets, restart Machines, or deploy an image.

## Run validation

Dispatch **Cloud staging validation** for the same commit. It serializes with deploy through the `staging-platform-lifecycle` concurrency group. The workflow starts only the staging platform Machines needed for the run, executes the existing black-box checks and optional failure drill, and stops the IDs it started in an always-run cleanup.

Cleanup failure is a failed run, even when the application checks passed. Treat a cancelled run or runner loss as requiring a manual final-state check.

## Manual emergency stop

Use only the staging app name; never use a production app name:

```text
fly machines list --app sindustries-platform-staging --json
fly machines stop <machine-id> --app sindustries-platform-staging
fly machines list --app sindustries-platform-staging --json
```

Do not use `fly apps restart`, `fly scale count`, or a public `/__status` request as a status read while the platform is stopped. The status wrapper reports `stopped (expected: on-demand)` and does not wake the app.

## Operational trade-offs

- Staging auto-post queues do not drain while the platform is stopped; a staged publish waits for the next validation window.
- A zero Machine floor does not mean zero total cost: retained storage, addresses, databases, and an active validation window can still incur charges.
- Do not overlap manual Fly operations with either lifecycle workflow. GitHub Actions concurrency cannot lock an operator shell.
- The standalone staging health-probe workflow, hostname, and app are retired. Production health-probe deployment remains owned by `deploy-production-health-probe.yml` and its production overlay.

## Evidence to attach to the PR

Record the workflow URLs, target commit, start and finish times, smoke/validation verdicts, cleanup result, and redacted final Fly machine JSON. For the retired probe, record provider/DNS evidence separately when the external retirement has been performed; repository tests must not destroy provider resources.

## Failure recovery

If a workflow fails, inspect its artifact and summary first, then check the staging app directly. Stop any remaining staging Machines. If the Fly API is unavailable, retry the stop after access is restored and record the interval; do not alter production as a workaround.
