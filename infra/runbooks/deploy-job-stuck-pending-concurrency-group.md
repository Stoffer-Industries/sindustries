# Runbook: a deploy job stuck at `pending` — it is queued behind a concurrency group, not awaiting approval

- **Incident key:** `deploy-job-stuck-pending-concurrency-group-2026-12-24`
- **Service:** CI — the reusable workflow `deploy-production-platform.yml` (`.github/workflows/`) and, through it, every Fly.io release on the `tom-stoffer` account
- **Severity:** high — every LATER deploy of the same workflow on the same ref is silently blocked; the blocker is invisible in the deployment status chain
- **Window:** 2026-12-24T02:39:13Z → 2026-12-24T21:04:39Z (18 h of deploys that could not start)
- **Task:** `0626a7b6-a82f-4a3b-9c05-70b9d2911f72` (production deploy of slice 1)

## Symptom

A deploy job sits for hours at:

```
status: pending   labels: []   steps: 0   runner_name: null   started_at: <frozen>
```

Every pass reads that as "waiting for approval", approves the deployment, waits, and finds
the job in exactly the same state. Two consecutive passes did this before the job was
looked at as a job rather than as a deployment.

The holder was an **older invocation of the same reusable workflow**, in an **older run**,
sitting in `waiting` for an environment approval since 2026-12-24T02:39:13Z.

## Root cause

`.github/workflows/deploy-production-platform.yml` declares:

```yaml
concurrency:
  group: deploy-platform-production-${{ github.ref }}
  cancel-in-progress: false
```

`github.ref` is `refs/heads/main` for every invocation, so all invocations share ONE group.
An invocation that is blocked **waiting for an environment approval** still HOLDS the group,
and `cancel-in-progress: false` guarantees the queue never self-drains. A later invocation
is therefore created `pending` and NEVER DISPATCHED — it is queued behind a holder that no
approval can release.

## The discriminator: read the JOB, not the deployment status chain

| job state | meaning | correct action |
|---|---|---|
| `labels: ["ubuntu-latest"]`, steps > 0 | dispatched, waiting on an environment approval | approve it |
| `labels: []`, `steps: 0`, `runner_name: null` | NEVER dispatched — queued behind a concurrency holder | **no approval will ever release this; find the holder** |

A job at `pending` with EMPTY `labels` and 0 steps is NOT waiting for a runner.

## Diagnosis

```bash
export GH_CONFIG_DIR=~/.config/gh-rowan; unset GH_TOKEN GITHUB_TOKEN
gh api 'repos/Stoffer-Industries/sindustries/actions/runs?status=waiting' \
  --jq '.workflow_runs[] | {id,status,run_attempt,head_sha,created_at}'
gh api repos/Stoffer-Industries/sindustries/actions/runs/<run_id>/jobs \
  --jq '.jobs[] | {id,name,status,labels,runner_name,steps:(.steps|length)}'
```

Enumerate EVERY live job of the same reusable workflow across ALL runs. A holder from an
OLDER run outranks yours — it was created first, so it holds the group.

## Clearing a stale holder

1. **A run-level cancel does NOT clear a job that is awaiting an environment approval.**
   `POST /repos/<owner>/<repo>/actions/runs/<run_id>/cancel` returns `{}` (204) and the job
   stays `waiting`.
2. **`reviewDeployment` does not exist on this GHES** (`Field 'reviewDeployment' doesn't exist
   on type 'Mutation'`). The mutation that exists is **`rejectDeployments`**, with the same
   input shape as `approveDeployments` — all GLOBAL node ids:

   ```graphql
   mutation {
     rejectDeployments(input: {
       workflowRunId: "WFR_kwLOReFwIc8AAAAL8V7yJw",   # global node id of the STALE run
       environmentIds: ["EN_kwDOReFwIc8AAAADq_Valw"],  # global node id of the environment
       comment: "Rejected: targets a stale sha and would roll production back. Its pending job
                  holds the deploy-platform-production-refs/heads/main concurrency group,
                  blocking the current deploy. No deployment occurs from this rejection."
     }) { clientMutationId }
   }
   ```

3. **Rejecting a stale deployment is strictly safer than cancelling or approving it.** It
   deploys nothing, it removes the rollback hazard, and it frees the concurrency group. Within
   ~40 s the stale run goes `cancelled`, the stale job goes `failure`, and the queued job
   moves `pending` → `waiting` WITH `labels` assigned (i.e. it is finally dispatched).

## Each job that uses an environment gets its OWN deployment record and its OWN approval

Approving by `(workflowRunId, environmentIds)` picks up whatever deployment is pending AT THAT
MOMENT. In this incident an approval was consumed by the sibling job "EAS update on main" in
the same run, leaving the deploy job still stuck — which is why the deployment status chain's
`log_url` pointed at a job that was not the one being debugged.

A re-run of a failed job creates a NEW attempt with a NEW `node_id` — read the node id of the
CURRENT attempt before approving.

## Verifying a deploy: prove it with an artifact, never with a status

```bash
flyctl releases --app <app> --json          # a new Version, greater than the previous one
curl -s https://<app-host>/health           # "version" != the previous sha
```

Deployment statuses are NOT evidence of a deploy, and an approval is NOT evidence either.
A FAILED provision step does not stop a running app: the failed `secrets set` created no
release, and the machine stayed `started` with 1/1 checks passing.

## Related trap: Fly.io overdue invoices

```
Error: failed to create release (status 403): Your account has overdue invoices.
       Please update your payment information: https://fly.io/dashboard/<org>/billing
```

This is an ACCOUNT-level block, not a code, CI, permission or approval problem: it fails
every release-creating call (`secrets set`, `deploy`) on every app in the account, while
reads (`releases`, `status`, `secrets list`) keep working. It is invisible until a deploy
actually reaches the release step — so a deploy that never started can be hiding it. Only the
account owner can settle it; no approval, code change or permission grant clears it.

## What a pass must NOT do

- Do not approve a deployment that is not pending — read the job first.
- Do not read the deployment status chain to decide whether a deploy is stuck.
- Do not report "waiting for approval" without checking `labels` and `steps` on the job.
- Do not resurrect a rejected stale deployment — it is a rollback target.

## Source

Retro row `a-stale-waiting-deploy-job-silently-holds-a-concurrency-group-and-blocks-every-later-deploy-of-the-same-workflow`
(`brain/ops/retro-notes/2026-12-25.md`), jobs `159134333243` (holder, `waiting`,
`labels: ["ubuntu-latest"]`, since 02:39:13Z) and `159344982674` (blocked, `pending`,
`labels: []`, since 09:40:31Z); run `51294171687` attempt 2 (sha `68e4905f`, stale) vs run
`51557194367` (sha `d4f128fb`).
