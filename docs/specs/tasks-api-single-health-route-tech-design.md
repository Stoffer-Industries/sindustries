---
status: approved
task_id: 564fbe70-ede4-4523-bff8-65873b93277e
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# tasks-api: one health route, carrying the deployed build identity

## Product intent summary

No linked product spec. This design implements task `564fbe70` directly:

> "`/api/v1/health` is a second health route for the tasks-api service that returns a HARDCODED
> `version: 'v1'` and carries no build identity — while the real `/health` route on the same service
> reports the deployed commit SHA. Having both is actively misleading: a probe of the
> `/api/v1`-prefixed path concludes the service has no build identity, when in fact the endpoint
> that reports it is serving the SHA."

> "There should be exactly ONE health route for the service, and it should carry build identity."

The task description was filed from the resolved incident
`tasks-api-production-serving-stale-non-git-export-image-2026-12-15`. During that incident the
live image was built from a non-git export tree, so it was deployed with no `GIT_COMMIT_SHA` and
its `/health` reported `"version": null` — an unambiguous build-identity failure that was live and
reporting for the whole incident and was never read, because the route being probed was
`/api/v1/health`, which reports the constant `v1` on every build.

## Delivery coordinates

| | |
|---|---|
| Task ID | `564fbe70-ede4-4523-bff8-65873b93277e` |
| Task title | tasks-api: one health route, and it must carry the deployed build identity (the /api/v1/health duplicate) |
| Repository | `Stoffer-Industries/sindustries` |
| Branch | `task-564fbe70-tasks-api-single-health-route` |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-564fbe70-single-health-route` |
| Base | `origin/main` @ `b93ebd70` |
| Cross-repo | `Stoffer-Industries/workspace` — runbook `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md` (AC4) |

## The defect, exactly as it stands

| Path | Registered at | Body | Build identity |
|---|---|---|---|
| `/health` | `services/tasks-api/src/app.ts:95` (registered **first**) | `{ status, service: 'tasks-api', version: process.env.GIT_COMMIT_SHA ?? null, dependencies }` | **YES** — `app.ts:101` |
| `/api/v1/health` | `services/tasks-api/src/routes/health.ts:36` via `createHealthRouter`, mounted at `services/tasks-api/src/app.ts:134` | `{ status, version: 'v1', dependencies }` | **NO — hardcoded literal** |

`createHealthRouter` is **local to tasks-api** (`services/tasks-api/src/routes/health.ts:34`).
`content-scheduler-api` has its own `src/routes/health.ts`; `budget-api` has no such router. So the
blast radius of changing the tasks-api router is contained to tasks-api — this is not a shared
package change.

`/api/v1/health` returns `{"status":"ok","version":"v1","dependencies":{"database":"ok"}}` on **both**
a correct build and a stale one, so probing it tells you nothing about which build is live.

### Why the duplicate is worse than a cosmetic duplicate

`TASKS_API_BASE_URL` is `https://<tasks-api-host>/api/v1`. The natural operator probe is therefore
`"${TASKS_API_BASE_URL}/health"` — which is `/api/v1/health`, the constant route. That mistake was
actually made and **published**: Ash's methodology 319 records that its first probe hit
`PROD + "/health"`, got `"version": "v1"`, read it as the version field having recovered, and that
the resulting claim ("the health check carries no commit or sha field") was wrong — it was wrong
*precisely because of this duplicate route*, and the true reading (`"version": null` on the root
route) was already in its own notes.

A constant route is therefore not merely redundant: it is a **trap that makes a probe look healthy
while telling you nothing**. The incident's proximate cause was reading the wrong producer of a
field (methodology 323: a field's meaning depends on which endpoint produces it).

## Decision: delete `/api/v1/health` (option a)

The task offers two options and prefers (a) "if nothing depends on `/api/v1/health`". The dependency
check was done by enumerating every consumer of the tasks-api health surface in this repository.

### Every caller of the tasks-api health surface — checked, with file and line

| Consumer | Line | Path it actually calls | Uses `/api/v1/health`? |
|---|---|---|---|
| Fly `http_check` for tasks-api | `infra/cloud/fly/tasks-api.fly.toml:86` | `/health` | **No** |
| Deploy/rollback smoke check | `infra/cloud/bin/deploy:88` (`PLATFORM_HEALTH_URLS=…/tasks-api/health`) | `/health` (via the consolidated platform's path prefix) | **No** |
| Production platform deploy workflow smoke step | `.github/workflows/deploy-production-platform.yml:331` (`URL="${origin}/health"`) | `/health` | **No** |
| Cloud-staging validation harness | `tests/cloud/staging-workflows.mjs:342` (`${url}/health`), read at `:350` (`json.version ?? json.service`) | `/health` | **No** |
| Health-probe service targets | `infra/cloud/observability/env/.env.example:128` (`HEALTH_PROBE_FLY_APPS=tasks-api=https://<fly-app>.fly.dev/health`), consumed at `infra/cloud/observability/health-probe/src/probe.ts:217` | `/health` | **No** |
| Health-probe's **own** route (a different service) | `infra/cloud/observability/health-probe/fly.toml:81` | `/healthz` | **No** — and it is the probe app, not tasks-api |
| Health-probe deploy workflow (the probe's own app) | `.github/workflows/deploy-production-health-probe.yml:151` | `/healthz` | **No** |
| Platform environment facts | `infra/cloud/platform/platform-environment-facts.mjs:245-266` | resolves an **origin only**, no path | **No** |
| tasks-api's own unit test | `services/tasks-api/test/health.test.ts:48`, `:68` | `/api/v1/health` | **Yes — the route's own test; updated by this change** |
| tasks-api README | `services/tasks-api/README.md:25` | lists `GET /api/v1/health` | **Yes — a doc line; updated by this change** |
| System doc | `docs/systems/tasks.md:580` ("Both public health surfaces …"), `:1166` ("`/health`, `/api/v1/health` and CORS `OPTIONS` stay public") | — | **Yes — doc text; updated by this change** |
| Historical specs (records of past designs, deliberately not edited) | `docs/specs/tasks-one-pager.md:295`, `docs/specs/mission-control-tasks-clerk-auth-tech-design.md:84` | — | Mention only |
| Frontend apps | `apps/**` | — | **No hits** |
| Shipped agent tooling | `agents/skills/ops/tasks-api/tasks_api_client.py`, `…/scripts/agent_task_queue.py` | neither health-checks | **No** |
| External monitoring | not enumerable from this repository | — | **Unknown — see Risks** |

`git grep -n "api/v1/health"` over `services/ apps/ packages/ infra/ .github/ tests/` returns
**exactly two** hits, both inside tasks-api's own test and README.

**Conclusion: nothing in this repository consumes `/api/v1/health`.** Every production consumer of
the tasks-api health surface — the Fly health check, the deploy smoke check, the staging harness and
the Grafana health-probe — already probes the root `/health`, which is the route that carries the
SHA. The route that carries no identity is the one nothing uses.

### Options considered and rejected

- **Option (b) — keep `/api/v1/health`, make it report the SHA.** Satisfies AC1's second branch and
  carries no external-breakage risk. Rejected as the primary shape because it keeps a second
  surface that has to be kept in agreement forever, and because the task's own preference is (a)
  once the caller check comes back empty. **It is retained as the documented reversal** (below),
  because it is a ~3-line change if an external consumer ever surfaces.
- **Option (a′) — delete the handler but leave a redirect from `/api/v1/health` to `/health`.**
  Rejected: it keeps a route on the path (so AC1's "exactly ONE health route" is satisfied in letter
  only), and a redirect is a *health* answer that is not a health answer — a probe that does not
  follow redirects sees `301`, which is a third distinct meaning on that path.
- **Move the health route into `packages/` and mount it in all three services.** Rejected as
  unbounded scope: this task is about the tasks-api duplicate, and a shared-package health contract
  would pull budget-api and content-scheduler-api into a production deploy for a duplicate route.

### The reversal, written down before it is needed

If an external consumer of `/api/v1/health` surfaces after the change, the reversal is to re-mount
`createHealthRouter` at `app.ts:134` with the **same metadata provider as the root route**
(`{ service: 'tasks-api', version: process.env.GIT_COMMIT_SHA ?? null }`) rather than the hardcoded
`'v1'` — i.e. option (b), implemented so that the two routes share one body producer and therefore
cannot disagree. AC1's second branch is explicitly permitted, so this reversal keeps the task
closable without a new task. The reversal is one commit and one deploy.

## Source of truth and service boundary

- **Natural source of truth for "what build is live":** the `GIT_COMMIT_SHA` environment variable
  injected at deploy time by `infra/cloud/bin/deploy` (guard and injection at lines 223-248), read
  by `services/tasks-api/src/app.ts:101`.
- **Natural source of truth for "what the service reports about itself":** the root `/health` route
  (`app.ts:95-102`). It is the only route that reports `service`, the only one that reports build
  identity, and the only one every monitoring consumer already calls.
- **The duplicate is a second source of truth for the same fact**, and it is a *wrong* one. Removing
  it leaves exactly one producer of the health body.
- **Data ownership:** unchanged — no database, no schema, no Prisma model, no migration.
- **API contract:** one public route is removed (`GET /api/v1/health`). `/health` is unchanged, and
  its body, status codes and dependency semantics are unchanged.

## Implementation plan

### Slice A — the guard (does NOT deploy; merge during the hold window)

New credential-free static check, following the existing `tests/cloud/scripts/check-*.mjs` pattern
(`check-production-deploy-contract.mjs` is the model):

- `tests/cloud/scripts/check-health-route-build-identity.mjs` — parses
  `services/tasks-api/src/routes/health.ts` and `services/tasks-api/src/app.ts`, finds every
  registered health route, and fails if any of them reports a `version` that is **not** derived from
  `process.env.GIT_COMMIT_SHA`. A constant literal (today: `'v1'`) is the failure it exists to
  catch. The check reads a small allow-list file so that it can be green **before** the fix lands.
- `tests/cloud/tests/check-health-route-build-identity.test.mjs` — `node --test` coverage for the
  check, in the shape of `tests/cloud/tests/check-production-deploy-contract.test.mjs`.
- `tests/cloud/known-constant-health-routes.json` — the allow-list. It carries one entry today
  (`/api/v1/health`), with a `remove_by` date and the task id. The check fails if an allow-listed
  entry's `remove_by` is in the past and the route is still present, so the allow-list cannot
  silently become permanent.
- `.github/workflows/ci.yml` — one CI step, `node tests/cloud/scripts/check-health-route-build-identity.mjs`
  plus its `--test` sibling. (`ci.yml` is **not** in the platform deploy filter, so this does not
  deploy.)

**Why `tests/cloud/` and not `services/tasks-api/test/`:** the platform deploy filter in `ci.yml`
contains `services/tasks-api/**`, `packages/otel-node/**`, `packages/budget-domain/**`,
`package.json`, `package-lock.json`, `infra/cloud/**` and two deploy workflow files. `tests/**` and
`docs/**` are **not** in it. A guard placed under `tests/cloud/` therefore merges and runs in CI
**without creating a Fly release**, which is exactly what Lox asked for in the hold comment
("the credential-free static assertion … is not in the platform filter and can be merged
independently"). The behavioural test (AC2) cannot live there — it needs the service — so it stays
in Slice B.

### Slice B — the fix (DEPLOYS; merge only after 2026-12-16T08:00:00Z)

- `services/tasks-api/src/routes/health.ts` — delete `createHealthRouter` and its `router.get('/health', …)`
  with the hardcoded `{ version: 'v1' }`.
- `services/tasks-api/src/app.ts` — delete the `createHealthRouter` import and the
  `app.use('/api/v1', createHealthRouter(checkDatabase))` mount at line 134. The other `/api/v1`
  routers (tasks, task-approvals, qa-agent-overrides, attention-owners, auth-session,
  required-approvals, tags, feature-task-analytics) are untouched — the health router is one mount
  among many and its removal does not affect them.
- `services/tasks-api/test/health.test.ts` — replace the two `/api/v1/health` cases with AC2's
  behavioural assertion (below). The 503 dependency-unaware case at `:48` is parameterised over both
  paths and becomes a single-path case.
- `services/tasks-api/README.md:25` — remove the `GET /api/v1/health` bullet.
- `docs/systems/tasks.md:580` — rewrite "Both public health surfaces (`/health` and `/api/v1/health`)"
  to name the single public health surface; `:1166` — "`/health`, `/api/v1/health` and CORS `OPTIONS`
  stay public" becomes "`/health` and CORS `OPTIONS` stay public".
- `tests/cloud/known-constant-health-routes.json` — delete the entry (the allow-list becomes empty).
- The PR body carries the **live before/after** (AC3), the **caller inventory** (AC1), the
  **deploy-trigger analysis** and the **AC1 hold window**.

### Slice C — the workspace runbook (different repo; no deploy)

`Stoffer-Industries/workspace` → `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md`.

**AC4's substance is already met by the runbook as written on 2026-12-15.** Its Detection block,
step 3, already:

- probes `https://tasks-api.sindustries.co.nz/health` and says so explicitly —
  *"probe /health (NOT /api/v1/health, which is hardcoded version 'v1')"*;
- asserts the `version` field is a hex SHA —
  `re.fullmatch(r"[0-9a-f]{7,64}", v)`;
- **exits non-zero when `version` is `null` or missing** — `if not (isinstance(v, str) and …): raise SystemExit(...)`.

That runbook was authored *after* the constant route was discovered, which is why it already probes
the right route. The one edit this change makes it **necessary** is the parenthetical: after
Slice B, `/api/v1/health` no longer returns a constant `v1` — it 404s — so the runbook's wording
becomes inaccurate and must say the route was removed rather than that it reports a constant.

Slice C therefore: (1) corrects that parenthetical to state that the route was removed on
2026-12-16 and that a 404 there is expected, not a fault; (2) keeps the SHA assertion exactly as it
is. Slice C lands independently of the deploy and does not touch the AC1 measurement window — it is
a different repository and does not create a Fly release.

Per AC4, the **PR body names the runbook path** (`infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md`
in `Stoffer-Industries/workspace`) so the cross-repo edit is not lost.

## The deploy trigger and the AC1 hold — the operative question Lox asked

Lox's comment on this task asked for two things, answered here:

1. **"Is the deploy trigger path-filtered on `services/`?"** No, and wider than that. The
   `platform` output of the `dorny/paths-filter` step in `ci.yml` is:

   ```
   services/tasks-api/**
   services/budget-api/**
   services/content-scheduler-api/**
   packages/otel-node/**
   packages/budget-domain/**
   package.json
   package-lock.json
   infra/cloud/**
   .github/workflows/deploy-staging-platform.yml
   .github/workflows/deploy-production-platform.yml
   ```

   `infra/cloud/**` is in the filter too (which is why the sibling task `a40542a6`, whose fix site
   is `infra/cloud/bin/deploy`, is under the same hold). Both `PRODUCTION_PLATFORM_DEPLOY_ENABLED`
   and `PRODUCTION_PLATFORM_PROVISION_ENABLED` were measured `true` on 2026-12-15, and the deploy
   job additionally requires a push to `main` and a green `merge-gate`.

2. **"Can the fix be scoped to avoid `services/`?"** **No — and this is the one place the answer is
   forced rather than chosen.** The route is registered in `services/tasks-api/src/app.ts:134` and
   defined in `services/tasks-api/src/routes/health.ts:34-37`. There is no way to remove or change
   a route without editing a file under `services/tasks-api/**`, which is inside the platform
   filter. A static check plus a docs change **cannot** express this fix: a static check asserts a
   property, it does not remove a route.

   **So the hold stays, and the design minimises what waits behind it instead:** Slice A (the
   permanent guard, the part that *can* live outside `services/`) merges during the hold window and
   is green in CI before the fix exists; Slice B (the two-file route change plus its tests and
   docs) is the only thing that waits for the window to close.

**The hold:** this task must not merge before **2026-12-16T08:00:00Z** (the AC1 candidate window
`[2026-12-15T08:00:00Z -> 2026-12-16T08:00:00Z]`). Slice B's PR body names that window and lists
its files against the platform filter, so an operator can see at a glance whether the merge
deploys. Slice A's files (`tests/**`, `.github/workflows/ci.yml`) are **not** in the filter and
create no release.

**The hold is documented, not mechanical.** There is no merge-hold file in the repo, no hold gate in
`pr_gates.rs`, and the Tasks API's `dependsOnIds` drives `dependencyBlocked` (a start-time block),
not a merge-time hold. The one mechanical lever — `PRODUCTION_PLATFORM_DEPLOY_ENABLED=false` — also
blocks legitimate deploys, so it is an owner decision and is not taken here.

## Test plan and AC-by-AC verification matrix

This matrix lives in this document only. It must **not** be copied into the PR body (the lobster
treats ACs in a PR body as "covered by implementation").

| AC | How it is verified | Layer | Where |
|---|---|---|---|
| **AC1** — exactly one health route, or both report the real build identity; the PR body names every caller checked (file + line) and shows each now uses `/health` | (a) The caller inventory table above, reproduced in the PR body with file:line; (b) `GET /api/v1/health` returns **404** after the change, `GET /health` returns 200 with the SHA; (c) the source contains exactly one health route registration | static + live | `services/tasks-api/src/app.ts:95` (the only registration left); PR body table |
| **AC2** — a test asserts that a request to **every** health route the service exposes returns a `version` that is a valid hex SHA or an explicit `null`, never `"v1"`; the test fails if a health route reporting a constant version is added | (a) The service-level behavioural test enumerates the service's health routes and asserts the `version` field is `/^[0-9a-f]{40}$/` or `null`, and asserts the literal `"v1"` appears in no health response; (b) the static guard from Slice A fails if a constant-version health route is added to the source; (c) the guard's own `--test` suite covers the constant-literal case | unit/integration + static | `services/tasks-api/test/health.test.ts`; `tests/cloud/scripts/check-health-route-build-identity.mjs` + `tests/cloud/tests/check-health-route-build-identity.test.mjs` |
| **AC3** — the PR body records the live before/after response body from **every** health route, against a real deployment, showing the build identity (or its absence) is now visible on each route; and lists the affected deploy-smoke-check and monitoring call sites if the route set changed | Live probes against production before and after the deploy: `GET /health` and `GET /api/v1/health`, with the full JSON body and the HTTP status of each; the "before" side is captured from the current production image (v72, SHA `b93ebd70…`) and the "after" side from the release that carries this change. The affected call sites are the table above, whose only behavioural change is that `/api/v1/health` now 404s | live | PR body (AC3 section) |
| **AC4** — the workspace runbook's Detection section probes `/health`, not `/api/v1/health`, and asserts the `version` field is a valid hex SHA, exiting non-zero when it is `null` or missing; the PR body names that runbook path | The runbook's Detection step 3 already does all of this — verified, with the quoted lines, in the Slice C section above. The only edit is the now-inaccurate parenthetical, which Slice C corrects. The PR body names the path and the cross-repo commit | cross-repo doc + PR body | `Stoffer-Industries/workspace` → `infra/runbooks/tasks-api-production-stale-image-silently-drops-routes.md` |

**E2E coverage:** none of the four ACs is a user-visible app flow — they are a public API surface, a
test invariant, a deployment record and a runbook. The task board UI does not consume
`/api/v1/health` (`git grep` over `apps/**` returns no hits), so there is no app-flow AC to cover
with a browser test, and a Playwright test for a route no app calls would be disproportionate. The
proportionate layer is: service-level request/response tests (AC1, AC2), the static guard and its
`node --test` suite (AC2), and live HTTP probes against production (AC3).

## `.openclaw` boundary notes

- **Cross-repo:** Slice C edits `Stoffer-Industries/workspace`, a different repository from the
  implementation. It cannot ride in the sindustries PR; the PR body names the path and the commit
  (AC4's own instruction). It does not create a release and does not touch the AC1 window.
- **No `~/.openclaw/` writes are needed.** The design does not change agent configuration, skills,
  cron or workspace memory formats.
- **The `GIT_COMMIT_SHA` injection contract is unchanged.** `infra/cloud/bin/deploy` resolves the
  SHA, refuses to deploy without a version signal, and injects it (lines 223-248). The separate
  defect in that guard — its "refusing to deploy without a version signal" branch is unreachable for
  a missing signal, and the production deploy smoke check does not compare the served SHA to
  `github.sha` — belongs to task `a40542a6` and is **deliberately not folded into this change**:
  `infra/cloud/**` is inside the platform deploy filter, so touching it would widen this PR's
  deploy surface and disturb the same measurement window.

## Risks and open questions

1. **An external consumer of `/api/v1/health` is not enumerable from this repository.** No uptime
   monitor configuration exists in either repo, and the surface is public and unauthenticated, so a
   third party could be probing it. *Mitigation:* the failure is loud (404, not a silent 200), the
   reversal is one commit, and the reversal keeps the task closable under AC1's second branch.
   *Open question for Quinn:* is any external uptime monitor or third-party integration known to
   call `https://tasks-api.sindustries.co.nz/api/v1/health`? If yes, the reversal (option b) is
   taken before Slice B merges, and the design's decision is updated here.
2. **The allow-list in Slice A can become permanent if Slice B slips.** *Mitigation:* the
   allow-list entry carries a `remove_by` date and the check fails once that date has passed with
   the route still present. The date is set to give slack after the hold lifts, and it is a
   deliberate forcing function, not a permanent exemption.
3. **A 404 on `/api/v1/health` is a new failure shape for anything probing it.** The route's
   removal changes a 200 into a 404 for that path. AC3's before/after record makes the change
   explicit rather than surprising.
4. **`docs/specs/tasks-one-pager.md:295` and
   `docs/specs/mission-control-tasks-clerk-auth-tech-design.md:84` will keep mentioning the
   removed route.** They are historical records of past designs and are deliberately not edited
   (rewriting a shipped design's record would be a worse lie than a stale sentence in a historical
   spec). `docs/systems/tasks.md` — the durable system doc — is updated.
5. **The AC1 hold is documented, not enforced.** Nothing mechanically prevents a merge before
   2026-12-16T08:00:00Z. The PR body names the window; the merge is still an operator decision.
6. **Slice A's CI step lands in `ci.yml`.** It creates no release (`ci.yml` is not in the platform
   filter), but it does add a required check to the merge gate. If that check is flaky it blocks
   every PR, so it is written to be deterministic and credential-free, in the shape of the existing
   `check-production-deploy-contract.mjs` check.

## Rollback

- **Slice A:** revert the commit. No runtime effect.
- **Slice B:** revert the commit and re-deploy. The route returns with the hardcoded `v1` — i.e. the
  defect returns — so a revert must be paired with the option-(b) reversal rather than a plain
  revert, unless the removal is being undone for an unrelated reason.
- **Slice C:** revert the workspace commit.
