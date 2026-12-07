# Cloud Platform Artifacts

SIndustries cloud deployment artefacts. Owner: Rowan. Approved tech design: [`docs/specs/cloud-deployment-foundation-tech-design.md`](../../docs/specs/cloud-deployment-foundation-tech-design.md).

This subtree is the **single source of truth** for how to recreate the SIndustries staging cloud target. It is intentionally split from `services/<svc>/` so the application services stay runnable from the repo root without depending on cloud-platform concerns.

## Layout

```
infra/cloud/
├── README.md                   # this file
├── fly/                        # Fly.io app specs (one per Fly app)
│   ├── tasks-api.fly.toml
│   ├── budget-api.fly.toml
│   ├── auto-post-worker.fly.toml
│   └── platform.fly.toml       # consolidated staging app (task 219fb673)
├── docker/                     # Dockerfiles
│   ├── tasks-api.Dockerfile    # RETIRED template (2026-11-07 cutover)
│   ├── budget-api.Dockerfile   # RETIRED template (2026-11-07 cutover)
│   ├── content-scheduler-api.Dockerfile # RETIRED template (2026-11-07 cutover)
│   ├── auto-post-worker.Dockerfile # RETIRED template (2026-11-07 cutover)
│   └── platform.Dockerfile     # LIVE staging image for all four processes
├── platform/                   # Consolidated platform code (task 219fb673)
│   ├── platform-environments.mjs # environment manifest (staging/production) + separation guards
│   ├── platform-services.mjs   # service registry + env mapping (single source of truth)
│   ├── platform-supervisor.mjs # entrypoint: spawns the children + the router
│   ├── platform-migrate.mjs    # the three per-service migrations (run by the deploy workflow, before flyctl deploy)
│   ├── nginx.conf.template     # in-container Host router template
│   └── tests/                  # supervisor unit tests
├── env/                        # Env-var contracts (no live values — owner-supplied)
│   ├── .env.example            # cross-service env contract + per-service reference index
│   ├── tasks-api.env.example
│   ├── budget-api.env.example
│   ├── auto-post-worker.env.example
│   ├── platform.env.example    # consolidated app's PLATFORM_* secrets (destination names)
│   ├── bootstrap-staging.env.example  # source names read by scripts/bootstrap-staging.sh
│   └── bootstrap-production.env.example  # source names read by scripts/bootstrap-production.sh
├── bin/                        # Operator-facing deploy/status/rollback wrappers (task 2850c5ac)
│   ├── deploy                  # Pin-and-deploy the platform app (service names are aliases)
│   ├── status                  # Check process types + machines across services
│   ├── rollback                # Roll the platform app back to a prior release (shared fate)
│   └── tests/                  # Stub-flyctl tests for the bin/ scripts
└── scripts/                    # Owner-supplied operational scripts (Quinn runs locally)
    ├── bootstrap-platform.sh   # the shared, environment-aware bootstrap (staging | production)
    ├── bootstrap-staging.sh    # thin wrapper -> bootstrap-platform.sh --environment staging
    └── bootstrap-production.sh  # thin wrapper -> bootstrap-platform.sh --environment production
```

CI's live staging deploy surfaces are `.github/workflows/deploy-staging-platform.yml` (the consolidated platform app) and `.github/workflows/deploy-staging-health-probe.yml` (the separate health-probe app); `.github/workflows/ci.yml` calls only these two. The four per-service reusable workflows — `deploy-staging-tasks-api.yml`, `deploy-staging-budget-api.yml`, `deploy-staging-content-scheduler-api.yml` and `deploy-staging-auto-post-worker.yml` — are retained but orphaned: they are `workflow_call`-only, and nothing calls them since their deploy jobs were removed from `ci.yml` on 2026-11-07, when the four underlying Fly apps were destroyed ahead of the cutover. They stay in the tree until the cutover cleanup in `docs/runbooks/platform-consolidation-rollback.md` §5 deletes them; `tests/cloud/scripts/check-deploy-workflow-stable-hostname.mjs` still requires three of them (tasks-api, budget-api, content-scheduler-api) to exist.

Mission Control and the Tasks app are static Vite SPAs and deploy as separate
Vercel projects using their co-located `apps/<app>/vercel.json` files. They
deliberately do not use Fly app specs or frontend containers; Fly remains the
runtime for APIs and workers.

## Services (staging)

Staging is ONE Fly app after the consolidation (task 219fb673). The cutover
landed on 2026-11-07: the four per-service staging apps were destroyed and
the platform app now hosts every service.

| Fly app                       | Source                       | Notes                                                                                  |
| ----------------------------- | ---------------------------- | -------------------------------------------------------------------------------------- |
| `sindustries-platform-staging`    | `services/tasks-api/` + `services/budget-api/` + `services/content-scheduler-api/` | **The staging app.** One Machine, one image, four processes: tasks-api (4001), budget-api (4002), content-scheduler-api (4003), auto-post-worker (no listener). An in-container nginx router maps the three hostnames to those ports, and the supervisor restarts a crashed child. No service code changes. |
| ~~`sindustries-tasks-api-staging`~~        | `services/tasks-api/`        | Retired 2026-11-07. Now a tasks-api child of the platform. Health at `/health`. Port 4001.       |
| ~~`sindustries-budget-api-staging`~~       | `services/budget-api/`       | Retired 2026-11-07. Now a budget-api child of the platform. Health at `/health`. Port 4002.                            |
| ~~`sindustries-content-scheduler-api-staging`~~ | `services/content-scheduler-api/` | Retired 2026-11-07. Now a content-scheduler-api child of the platform. Health at `/health`. Port 4003.                         |
| ~~`sindustries-auto-post-worker-staging`~~ | `services/content-scheduler-api/src/workers/autoPostWorkerMain.ts` | Retired 2026-11-07. The worker still runs — as a child of the platform, on the same BullMQ queue. **Not** HTTP-exposed. |

The per-service `fly/*.fly.toml` files are retained as historical templates
only. The production migration they were kept for has landed: production runs
the one consolidated platform app too
(`infra/cloud/fly/platform.production.overlay.toml` →
`sindustries-platform-production`, task `fb1240c0`), so in neither environment
is a per-service app ever created. No operator surface deploys them any more
— `infra/cloud/bin/deploy` resolves every service name to
`infra/cloud/fly/platform.fly.toml` — and
`infra/cloud/scripts/tests/retired-staging-apps.test.sh` fails the build if
one comes back: a resurrected worker app would be a SECOND consumer on the
same BullMQ queue, and every scheduled post would be processed twice,
silently. Their pending deletion is recorded in
`docs/runbooks/platform-consolidation-rollback.md` §5.

The stable staging hostnames are live: each
`<service>.staging.sindustries.co.nz` CNAME points at the consolidated
platform app (task `5cb4a8fe`), and each surface answers at the root of its
own hostname. The platform's provider hostname remains the documented
fallback, reached on the router's path-prefix routes
<!-- stable-fallback: provider URL — the stable staging CNAME and cert are live (verified 2026-11-18); the provider-host path-prefix route stays the documented fallback -->
(`https://sindustries-platform-staging.fly.dev/tasks-api/health`). The
cutover and backout procedures are in
`docs/runbooks/platform-consolidation-rollback.md`; the shared-fate
consequences are in `docs/systems/cloud-platform.md` §"Shared-fate topology
(staging)".

The auto-post-worker source lives in `services/content-scheduler-api/` after the 94d5e4fc content-scheduler extraction (task `94d5e4fc-1b31-4d04-a13b-4f69a7ec297a`) — the design predates that move but Quinn's APPROVED review on PR #508 stated "implementation PRs can stack on top", so the worker builds from content-scheduler-api's source tree inside the platform image.

## Quinn-owned vs Rowan-implemented boundary

| Owner  | Asset                                                                                                                  |
| ------ | ---------------------------------------------------------------------------------------------------------------------- |
| Quinn  | Fly.io API token, Neon connection string + DIRECT_URL, Fly-managed Upstash connection URLs, DNS provider token.       |
| Quinn  | First-time execution of `bootstrap-staging.sh` (requires live secrets; never runs in CI).                              |
| Quinn  | DNS record creation (CNAMEs for the `*.staging.sindustries.co.nz` / `*.sindustries.co.nz` names; Cloudflare DNS — live since 2026-11-10).                                                                   |
| Rowan  | All artefacts under `infra/cloud/` and `.github/workflows/deploy-staging-*.yml`.                                       |
| Rowan  | PR reviewable surface for the deploy topology itself.                                                                  |
| Shared | GitHub Actions repo secrets: `FLY_API_TOKEN` (Quinn registers once; Rowan references by name only).                    |

Workflow YAML references secret names only (`secrets.FLY_API_TOKEN`); no live values are committed.

## Deploying

Staging is one app, so there is one deploy:

```sh
# 1. Set up secrets once (Quinn; idempotent — re-running it is safe).
#    The platform app takes APP-LEVEL secrets (the PLATFORM_* names the
#    supervisor maps onto each child), and the platform provisioner owns
#    that mapping — use it rather than writing secrets by hand:
node infra/cloud/platform/platform-provision-secrets.mjs \
  --app sindustries-platform-staging --org personal

# The provisioner is parameterised by environment (task fb1240c0). The
# default is staging, so the command above is unchanged. For production,
# pass the environment id: it selects the app name, the GitHub Environment
# source names, the schemas, the base URLs and the approval actors, and it
# turns on the fail-closed guards that refuse a value carrying a
# staging/dev hostname, a placeholder or a localhost address:
node infra/cloud/platform/platform-provision-secrets.mjs \
  --environment production --org personal

# 2. Deploy (CI does this on push to main; manual override via workflow_dispatch)
fly deploy --config infra/cloud/fly/platform.fly.toml --strategy canary
```

The CI workflow runs `--strategy canary` for every deploy. The post-deploy
smoke check curls the three path-prefix health routes on the platform's
provider hostname and greps `fly logs` for the auto-post worker's structured
startup line `[content-scheduler-worker] starting (adapter=bullmq)`. Failed
http_checks automatically remove the machine from the load balancer; rollback
is app-wide on the consolidated platform app —
`fly releases rollback --app sindustries-platform-staging` (see
`docs/runbooks/platform-consolidation-rollback.md` §4 "Backout", the live
rollback runbook; the prior `docs/runbooks/cloud-deployment-rollback.md` was
retired in PR #583).


## Operator wrappers (task 2850c5ac)

The CI workflow above is the canonical deploy path. The `bin/` wrappers are
for ad-hoc canaries, rehearsal, and incident-time hotfixes — they target
the same Fly apps via the local `flyctl` CLI, not via GitHub Actions.

Staging is one Fly app now, so every service name in these wrappers is an
ALIAS for the consolidated platform app. `bin/deploy tasks-api` deploys the
platform (the only app that can serve tasks-api), and `bin/status tasks-api`
reports the platform app plus the state of the tasks-api CHILD inside it,
read from the supervisor's `/__status` payload. A rollback is shared-fate:
it rolls every service back together.

```sh
# Deploy the platform, pinning an immutable image tag (no :latest).
# Without --image the deploy builds from local source (no registry push).
STAGING_PLATFORM_DEPLOY_ENABLED=true infra/cloud/bin/deploy tasks-api --image registry/repo:abc123

# Inspect the running state (the platform app + every child's state).
infra/cloud/bin/status
infra/cloud/bin/status tasks-api --json

# Roll the platform back to the previous release (or to a specific version).
# Non-interactive callers must pass --yes; dry-run prints the command and
# exits without invoking flyctl.
infra/cloud/bin/rollback tasks-api --dry-run
infra/cloud/bin/rollback budget-api --yes
infra/cloud/bin/rollback content-scheduler-api --yes
infra/cloud/bin/rollback auto-post-worker --yes --to-version 41
```

Each wrapper requires `FLY_API_TOKEN` in the environment (Quinn-owned).
Run `infra/cloud/bin/{deploy,status,rollback} --help` for the full flag
list. The tests under `infra/cloud/bin/tests/` stub `flyctl` and `curl`
to assert each wrapper's contract (image pinning, smoke checks,
degraded detection, rollback argv shape).

### Credential redaction on the operator surfaces

Two operator surfaces show text that `flyctl` produced: `bin/status`
(when `flyctl status` fails) and the platform provisioner
(`infra/cloud/platform/platform-provision-secrets.mjs`, which echoes the
flyctl child's stderr). BOTH redact through ONE module,
`infra/cloud/platform/redact-output.mjs`, so their rules cannot drift
apart again — they used to, and a `postgres://` DSN printed in the clear.

The module masks URL/DSN credentials, JSON credential fields, the
`Authorization: Bearer`/`Basic` and Fly `FlyV1` header forms,
`NAME=value` assignments, the credential keywords (`token`, `password`,
`secret`, `credential`, `api_key`) and Fly's own `fly_<token>` form.
Closing punctuation stays OUTSIDE the mask, so a diagnostic reads
`Error: failed (token=[redacted])` with its closing bracket intact
rather than losing a character the operator is reading.

The module's contract is `infra/cloud/platform/tests/redact-output.test.mjs`
(run by the `infra/cloud bootstrap + fly.toml + no-pnpm-pin tests` CI job);
the shell surface's own per-shape regression cases are in
`infra/cloud/bin/tests/status.test.sh`.

### Egress: flyctl runs with direct egress

`bin/status` calls `flyctl` with `HTTP_PROXY`, `HTTPS_PROXY`,
`http_proxy`, `https_proxy`, `SSL_CERT_FILE` and `SSL_CERT_DIR` UNSET —
the same proxy policy `agents/lib/github-cli.sh` keeps for `gh`, plus
the CA-bundle variables. An ambient TLS-intercepting proxy makes flyctl
fail with `x509: "api.fly.io" certificate is not trusted` while `curl`
and `openssl s_client` verify the same host cleanly: the cause is the
operator's shell, not the platform. The CA-bundle variables go with the
proxy ones because on this host the ambient `SSL_CERT_FILE` points at the
egress proxy's trust bundle, so a DIRECT connection would verify Fly's
certificate against the proxy's CA and fail the same way.

On a host whose ONLY egress is a proxy (or whose root CA lives only in
the ambient bundle), set `FLY_STATUS_USE_AMBIENT_PROXY=1` and the
operator's environment is passed through to the flyctl call untouched.


## Fly right-sizing (task 2de2673e)

`infra/cloud/scripts/right-size-fly.mjs` is the guarded operator CLI for the
right-sizing task: it inventories the whole Fly organisation, prices it against
Fly's published price table, and refuses any mutation it cannot prove is safe.
It is NOT a deploy path — the deploy workflows in this directory remain the
only way a production release is made.

```sh
# Read-only: capture the live organisation (refused inside the repo), classify
# it against the declared topology, and price it.
node infra/cloud/scripts/right-size-fly.mjs capture  --out "$HOME/fly-evidence/capture.json"
node infra/cloud/scripts/right-size-fly.mjs inventory --capture "$HOME/fly-evidence/capture.json" --topology derived
node infra/cloud/scripts/right-size-fly.mjs reconcile --capture "$HOME/fly-evidence/capture.json" --topology derived

# Print the declared topology, derived from the committed configuration.
node infra/cloud/scripts/right-size-fly.mjs topology

# Render a candidate size and prove ONLY the VM memory differs from the
# committed production overlay.
node infra/cloud/scripts/right-size-fly.mjs candidate-config --surface health-probe --memory-mb 256 --out "$HOME/fly-evidence/probe-256mb.toml"
```

**The rules the tool enforces.** A capture carries raw egress addresses and a
candidate config is production topology, so both are written OUTSIDE the
working tree, mode 0600 — the CLI refuses a path inside a git tree. A mutation
touches exactly ONE object: a comma, a glob or a space in a target is refused,
not trimmed. `preflight` is fail-closed and issues a confirmation nonce only
when there are no blockers: stale evidence (>30 minutes), an unknown or
undeclared target, a Machine that is still serving, a concurrent release, a
config drift against the manifests, an allowlisted or unowned egress
allocation, an unreadable or unhealthy health read, and a missing rollback are
all hard blockers. "Unreadable" is never reported as "empty".

**Documentation.** The procedure — who owns the window, the five-step
`preRead -> decision -> action -> postRead -> rollback` chain, the guard table
and the rollback per surface — is in
[`docs/runbooks/fly-right-sizing.md`](../../docs/runbooks/fly-right-sizing.md).
The dated evidence record is
[`docs/infra/fly-right-sizing-evidence-template.md`](../../docs/infra/fly-right-sizing-evidence-template.md);
it carries counts, types, sizes and one-way fingerprints only, never a raw IP,
a token or a candidate config.

**State of the task (as of 2026-12-07).** The live organisation is 5 apps,
9 Machines (4 running), 14 IP allocations (4 static): a compute floor of
$32.76/month plus $14.40/month of static egress. Static egress is the biggest
lever, not memory, and the free tier is NOT reachable by resizing — the free
plan's $5 credit does not cover static egress IPs, and 4 running Machines are
above its 3-Machine limit. There is also no provably-stale Machine to delete:
every stopped Machine is rollback material of a declared app. The production
trials (probe 512->256 MB, platform 2048->1024 MB) and the egress audit need
an operator window and the dependency-owner facts that do not exist yet.


## First-time environment creation

Quinn runs `infra/cloud/scripts/bootstrap-staging.sh` once. The script:

- Verifies the `fly` CLI is installed and authenticated.
- Creates the platform Fly app if it is missing (`fly apps create ...`).
- Registers the app-level `PLATFORM_*` secrets through the platform
  provisioner (`infra/cloud/platform/platform-provision-secrets.mjs`), which
  is the single implementation of the source-to-secret mapping and fails
  closed when a source is missing. The values come from a local
  `infra/cloud/.env.local` file (Quinn never commits this).
- Runs the platform's Prisma migration chain (`--migrate`).
- Performs a smoke deploy of the platform (`--deploy`).
- Surfaces a final report with the app URL and the service routes.

The retired per-service names are refused by the script: bootstrapping one
would recreate an app that must stay destroyed.

The script is idempotent — re-running it does not destroy existing apps.

### Production (task fb1240c0)

Production is the SAME implementation, selected by the environment manifest
(`infra/cloud/platform/platform-environments.mjs`); no environment fact is
copied into a script. `bootstrap-staging.sh` and `bootstrap-production.sh`
are thin wrappers over `bootstrap-platform.sh --environment staging|production`.

| | staging | production |
|---|---|---|
| Entry point | `infra/cloud/scripts/bootstrap-staging.sh` | `infra/cloud/scripts/bootstrap-production.sh` |
| Local env file (gitignored) | `infra/cloud/.env.local` | `infra/cloud/.env.production.local` |
| Source contract (placeholders only) | `infra/cloud/env/bootstrap-staging.env.example` | `infra/cloud/env/bootstrap-production.env.example` |
| Operator contract | this file | `docs/cloud/production-source-contract.md` |
| Platform app | `sindustries-platform-staging` | `sindustries-platform-production` |
| Health-probe app | `sindustries-health-probe-staging` | `sindustries-health-probe-production` |
| Deploy gate | `STAGING_PLATFORM_DEPLOY_ENABLED=true` | `PRODUCTION_PLATFORM_DEPLOY_ENABLED=true` |
| Provision gate (CI) | — | `PRODUCTION_PLATFORM_PROVISION_ENABLED=true` |
| Migrations gate | `STAGING_PLATFORM_MIGRATIONS_ENABLED=true` | `PRODUCTION_PLATFORM_MIGRATIONS_ENABLED=true` |
| Fly config | the shared `infra/cloud/fly/platform.fly.toml` | the shared config + `platform.production.overlay.toml`, rendered to `platform.production.fly.toml` (gitignored) |

Production-specific properties, all enforced before anything is written:

- The app name is NOT overridable: the environment is one app, and the
  per-service apps are never created.
- The local env file is PARSED with an allow-list, never sourced into the
  script's shell. It contributes the source keys and the Fly org; the
  environment, the app, the gates and the facts are the manifest's and
  are `readonly` in the script, so a copy of the staging env file cannot
  point the production bootstrap at staging.
- A value that still carries a staging/dev hostname, a placeholder or a
  localhost address is REFUSED by the provisioner before any Fly mutation
  (the bootstrap runs the provisioner in `--dry-run` mode first).
- The deploy is gated twice: `--deploy` AND the environment's deploy gate
  variable. The migrations carry their own gate, because they change the
  database.
- The effective Fly config is the shared topology plus a small overlay
  (app name, environment id, CORS origins, probe cadence). An overlay may set `app` and
  the six environment-owned `[env]` keys and nothing else, so it cannot
  fork the platform topology; and the overlay's app name must be one of
  the environment's own apps, so a stale overlay cannot deploy
  production to staging.

Production live provisioning (create the Neon branch, create the app, set
the spend limit, publish DNS) is the operator sequence in
`docs/specs/production-environment-provisioning-tech-design.md` Slice D.

#### Production bootstrap / deploy / rollback index

| Step | Command | Owner | Gate |
| --- | --- | --- | --- |
| Bootstrap the production app (local, once) | `infra/cloud/scripts/bootstrap-production.sh` | Quinn | the bootstrap refuses to write until the provisioner's dry-run passes; the deploy step additionally needs the deploy gate variable to be `true` |
| Register the production app-level secrets | `infra/cloud/platform/platform-provision-secrets.mjs --environment production` | Quinn | refuses a value that still carries a staging/dev hostname, a placeholder or a localhost address |
| Provision in CI | `.github/workflows/deploy-production-platform.yml` | CI | `PRODUCTION_PLATFORM_PROVISION_ENABLED=true` |
| Deploy the production platform | `.github/workflows/deploy-production-platform.yml` | CI | `PRODUCTION_PLATFORM_DEPLOY_ENABLED=true` |
| Deploy the production health probe | `.github/workflows/deploy-production-health-probe.yml` | CI | `PRODUCTION_HEALTH_PROBE_DEPLOY_ENABLED=true` |
| Run the production migrations | the migrations job of `.github/workflows/deploy-production-platform.yml` | CI | `PRODUCTION_PLATFORM_MIGRATIONS_ENABLED=true` |
| Re-read the effective production facts | `node infra/cloud/platform/platform-environment-facts.mjs --environment production` | anyone | read-only; prints names and flags, never secret values |
| Prove the production Neon treatment (AC2) | `node tests/cloud/scripts/check-production-neon-evidence.mjs <evidence-file>` | Quinn | the gate fails closed unless the redacted evidence proves the three schemas, one write-capable and schema-scoped role per schema, and denied staging/dev connections. The accepted Neon Free control is named `schema-scoped-service-roles`; the paid-plan path still requires a non-empty IP allowlist. The contract is `docs/cloud/production-neon-contract.md` |
| Capture the production provisioning state | `node infra/cloud/scripts/capture-production-provisioning-state.mjs --out <state-file> [--operator-evidence <file>]` | anyone | read-only against Neon, Fly, the GitHub `production` Environment and Cloudflare DNS; writes names, flags, counts and one-way host fingerprints only, never a credential value. Fly GraphQL supplies the managed Upstash add-on's name, plan, region, status and a fingerprint of its endpoint host; no direct Upstash account credential is used. Each production Fly app is read independently through the Machines API for existence, Machine state, plain deployed configuration and secret names. Fly intentionally withholds secret values from Machine `config.env`, so the deployed probe publishes `sindustries_health_probe_target_info` on `/metrics`; the capture reads only its target label/kind/fingerprint and compares those fingerprints with the production Fly, Neon and Redis control-plane facts. The committed `infra/cloud/evidence/production-operator-evidence.json` is loaded automatically; `--operator-evidence` overrides it for a one-off capture. The operator's value-free read-backs are bound to the production surfaces they cover; a recorded slot must carry an inspectable `evidenceRef`, and a read-back stamped after the capture is refused. The capture also reads each production app's APP-SCOPED STATIC EGRESS ADDRESSES as a count, a region and a fingerprint per address, and the Neon project's allowlist entries as fingerprints, so the paid-plan IP-allowlist path remains checkable. The addresses themselves never reach the artifact. On the accepted Neon Free control, those gates are reported not applicable rather than green. |
| Check the production provisioning gates | `node tests/cloud/scripts/check-production-provisioning-state.mjs <state-file>` | anyone | fails closed per gate and names the owner of the open Slice D step; the DNS gates are bound to `infra/cloud/hostname-matrix.json`, so they cannot agree with a drifted matrix. Every gate is also bound to the environment manifest for the facts it compares against, and a gate whose expectation set is empty fails rather than passing vacuously — "all 0 required source secrets are present" is not evidence. The production app gates read the app's own existence fact, so "the app does not exist", "the state could not be read", "there is no deployed release" and "nothing is running on it" are four different answers with four different owners instead of one reason that blames the operator for a read that never happened. The production app secret-inventory gate is bound to the provisioner that registers those names, so the GitHub source gate (the Environment carries the values) and the app gate (the values landed on the app) cannot disagree. The deployed probe-cadence gate is bound to the production health-probe overlay — the file Fly deploys — so the gate proves the DEPLOYED app carries the declared production cadence rather than the staging daily one, and a read that could not look is an open gate rather than an app with no cadence. The obligations Fly cannot expose programmatically (the production spend bound), and the ones that need credentials, elapsed time or a live network (the separation denial proof, one successful probe interval, the API health responses, the DNS resolution and TLS read-back), are reported as `operator-required` rather than green — and the operator closes them by recording a value-free read-back in the artifact's `operatorEvidence` section, which is what turns an open obligation into a met one. The spend-bound slot also names WHICH control was read back — `fly-native-spend-limit` or `prepaid-capped-billing-method` (the approved control on this account, which has no native Fly spend-limit surface) — because a read-back that does not say what bounded the spend cannot be checked against what was set, and a slot with no control or an unknown one is refused. A recorded read-back must also name the production surfaces it covered, in `targets`: the checker compares that list against the surfaces the repository expects for that slot — the production app scope, the production health-probe app, the consolidated production platform app, the three production API hostnames, every production hostname, and the production branch with the staging and dev credentials — and leaves the obligation open when the record names none of them, only some of them, or a surface production does not use. The expected sets are derived from the environment manifest and the hostname matrix, so they cannot drift from the topology production uses. The `fly.spend-limit-before-public-exposure` gate enforces the ORDER the approved design makes a hard gate: while the production hostnames are published, the consolidated production platform app is running, or the production health probe is running, an artifact with no recorded spend-limit read-back FAILS, so the exposure cannot stand on an unset limit. The platform app is exposure in its own right — every production API hostname points at it and Fly gives it its own public `.fly.dev` hostname, so it answers on the public internet before any DNS record exists. The `fly.spend-bound-ordering` gate enforces the ORDER itself: the capture records WHEN production became publicly exposed (the Cloudflare record's creation time, the production platform app's release creation time and the production probe app's release creation time) and the bound's read-back time is compared with it, so a bound read back AFTER the exposure fails until the deviation is accepted through the `flySpendOrderingDeviation` slot (the same value-free shape as every other read-back, with a pointer to the acceptance, and it must name every exposed surface — the production hostnames, the health-probe app and the production platform app) or the exposure is rolled back until the bound is in place. AC2's connectivity control depends on the Neon plan. The production organisation deliberately remains on Free, where IP Allow is unavailable, so the accepted control is `schema-scoped-service-roles`: one write-capable, schema-scoped login role per production schema, plus denied staging and dev connections. The checker proves `neon.connectivity-restriction` from the live role inventory, the denial proof and the recorded acceptance. On a complete Free-plan record, `neon.ip-allowlist`, `neon.ip-allowlist-source` and `neon.ip-allowlist-match` are NOT APPLICABLE — the repository does not claim an allowlist that the provider cannot express. A Free-plan artifact without the complete accepted control still fails closed. The app-scoped Fly egress addresses allocated for the abandoned allowlist path are a cleanup candidate, not an AC2 gate. The app-scoped egress read must also prove that it fetched the WHOLE address set: the provider reports how many addresses it holds beside the page it returned, and the capture records both. The Neon allowlist gates compare that set exactly, so a read that fetched part of it is refused rather than compared — and it never accuses the operator of not allowlisting an address the capture never read. |
| Print the operator read-back record | `node infra/cloud/scripts/print-operator-evidence-template.mjs [--out <file>]` | anyone | prints the blank `operatorEvidence` record with every slot's production surfaces pre-filled from the environment manifest and the hostname matrix — the same surfaces the gate compares against, so the operator fills in the read-back time, a REQUIRED POINTER to the read-back and optional scope instead of guessing a surface string; every slot starts at `recorded: false`, so a blank template closes nothing, and the script refuses to print when the repository names no surface for a slot |
| Roll back a bad production release | `fly releases rollback --app sindustries-platform-production` | Quinn | app-wide: one Machine carries all four services |

The production Neon treatment — the branch, its three schemas, the service
roles that carry the DSNs, and the connectivity restriction — is contracted
in `docs/cloud/production-neon-contract.md`, and `tests/cloud/scripts/check-production-neon-evidence.mjs`
is the gate that decides whether a redacted evidence artifact actually
proves it.

Rollback for production is app-wide for the same reason staging's is — the
production platform is one Machine carrying four services, so
`fly releases rollback` restores the whole platform to a prior image and
cannot roll one service back. The full sequence is in
`docs/runbooks/platform-consolidation-rollback.md`. The production topology,
its shared-fate consequences, the spend-limit rule and the credential
boundary are written up in `docs/systems/cloud-platform.md`
("Production topology"); the operator-facing blocker list is
`docs/cloud/production-blockers.md`.


## PR strategy

WS1 shipped as five stacked PRs, all merged in August 2026:

1. **PR #1 ✅:** tasks-api proof-of-concept. Demonstrates the layout, the Fly spec shape, the Dockerfile pattern, and the CI workflow pattern. [PR #514, merged 2026-08-23]
2. **PR #2 ✅:** budget-api slice (mirrors PR #1). [PR #527, merged 2026-08-24]
3. **PR #3 ✅:** auto-post-worker Fly app (separate process; builds from content-scheduler-api source; **no HTTP exposure**). Added `infra/cloud/fly/auto-post-worker.fly.toml` + `infra/cloud/docker/auto-post-worker.Dockerfile` + `.github/workflows/deploy-staging-auto-post-worker.yml`. No Prisma `release_command` (worker does reconciliation in code, not as part of canary deploy) and no `http_service` block. [PR #528, merged 2026-08-24]
4. **PR #4 ✅:** `bootstrap-staging.sh` + `env/.env.example` + per-service `.env.example` files. [PR #529, merged 2026-08-25]
5. **PR #5 ✅:** `docs/systems/cloud-platform.md` (durable AC4 doc) + `docs/runbooks/cloud-deployment-rollback.md` (that runbook was retired in PR #583 along with all `docs/runbooks/` artefacts — the rollback command + verify sequence is preserved in `docs/specs/cloud-deployment-foundation-tech-design.md`). [PR #530, merged 2026-08-25]

**Those slices describe the retired per-service staging topology.** The four per-service Fly apps they deployed were destroyed on 2026-11-07 and replaced by the single consolidated `sindustries-platform-staging` app — one Machine, four supervisor children (`infra/cloud/fly/platform.fly.toml`, `docs/systems/cloud-platform.md`). The per-service `fly.toml` / Dockerfile / deploy-workflow files named above stay in the tree only until the cutover cleanup in `docs/runbooks/platform-consolidation-rollback.md` §5 deletes them; that runbook also holds the rollback procedure for the current topology.

Stacking rationale: each slice is reviewable in isolation (~150 LoC); Quinn can steer on PR #1 before Rowan replicates the pattern to budget-api and the worker.

### Note on the auto-post-worker source path

The worker builds from `services/content-scheduler-api/src/workers/autoPostWorkerMain.ts` — Quinn's APPROVED review on PR #508 explicitly approved "implementation PRs can stack on top" of the content-scheduler extraction, which landed as `services/content-scheduler-api`. There is no standalone `services/auto-post-worker/` workspace, so there is nothing to retarget: the platform image copies the `services/content-scheduler-api` tree (`infra/cloud/docker/platform.Dockerfile`) and the supervisor starts the worker as a queue-bound child with no HTTP listener (`npm run content-scheduler:worker --workspace services/content-scheduler-api`, wired in `infra/cloud/platform/platform-services.mjs`). The per-service worker Dockerfile and Fly spec still in the tree are retired artefacts awaiting the §5 cleanup, not the build path.
