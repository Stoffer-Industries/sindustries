---
status: draft
task_id: 1cbf0b19-c17e-4c15-b2c1-26cec29e18d5
product_spec: null
shipped_pr: null
shipped_date: null
---

# Triage the npm audit findings and pin the reachable ones — Tech Design

## Product spec link

- Product spec: **not required** — this is a `code` task (taskType: code). Its acceptance criteria in the task description ARE the specification.
- Task API detail: `http://localhost:4001/api/v1/tasks/1cbf0b19-c17e-4c15-b2c1-26cec29e18d5`
- Source: Sindustries Weekly Repo Audit 2026-W53 (soft failure reported by Rowan) and audit PR #1333 (high-severity dependency risk, triage recommended).

## Task and repository

- Task ID: `1cbf0b19-c17e-4c15-b2c1-26cec29e18d5`
- Task title: `💻 Triage the npm audit findings: 5 of 115 are reachable in production (proxy-addr is a rate-limit bypass)`
- Repository: `Stoffer-Industries/sindustries` (all four services live in this repo: `services/tasks-api`, `services/budget-api`, `services/content-scheduler-api`, `services/gymtrack-mcp`; `apps/tasks` is the board UI)
- Branch: `task-1cbf0b19-npm-audit-production-pins`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-1cbf0b19-npm-audit-production-pins`

## `.openclaw` boundary

None. No `~/.openclaw` file, agent-runtime configuration or credential changes. If the audit policy needs to run in an agent-owned workflow, the policy is recorded as a repo rule first (AC6) and any automation is a separate task.

## Implementation plan (file / module scope)

1. **Reproduce the baseline (AC7).** `npm audit --omit=dev` from a clean `npm ci` — record the production closure count, the severity mix, and the per-package reachability classification for all 86 production findings. The classification (production-closure + reachable / production-closure + unreachable / dev-only / Windows-only / build tooling) is recorded with the audit PR, so the next audit is a DIFF of reachable findings, not a diff of a raw count.
2. **Pin the reachable criticals/highs.**
   - `proxy-addr` → `>=2.0.8` via an npm `overrides` entry (express pins `~2.0.7`). This is the GHSA-jqcg-44mw-7w3h IPv4-mapped-IPv6 trust-subnet bypass; `services/gymtrack-mcp/src/app.js:400` sets `app.set('trust proxy', 1)` and rate-limits the OAuth write surface on `req.ip`, so the bypass is reachable on a production rate limit.
   - `dompurify` → `>=3.4.19` in `apps/tasks`, with a test that exercises the IN_PLACE and CUSTOM_ELEMENT_HANDLING shapes the advisories name.
   - `zod` → `>=4.6.6` in `services/tasks-api` and `services/content-scheduler-api`, with the request-body size bounded so a large constrained collection cannot exhaust memory.
   - `body-parser` → `>=1.20.9` (via `overrides` where express pins it) AND an explicit, valid `limit` set on every Express service's body parser — the "invalid limit silently disables enforcement" path is closed by the explicit limit, not by the version alone.
   - `@opentelemetry/sdk-node` → either `>=0.219.0` without a major jump, or explicitly ACCEPTED with a written rationale; the 0.303.0 major jump is tracked separately and not bundled into this change.
3. **Record the policy (AC6).** A production-dependency audit policy in the repo's audit docs: `npm audit --omit=dev` is the gate, and a finding is actionable only when its package is in the production closure of a shipped service. A CI job (or a documented manual gate if CI wiring is heavier than the policy) runs it.
4. **No bundling.** The dependency pins, the body-parser limits and the policy are separable slices in the same PR; each is revertible on its own.

## Ownership boundary check

- Natural source of truth: **repo-owned dependency policy** — the pins live in the workspace `package.json` files (the only place a version can be enforced), and the policy lives in the repo's audit docs. Neither the Tasks API nor any service owns "which dependency versions are allowed".
- Direct consumers: the four shipped services and the board UI. None of them may own the policy.
- Data ownership: unchanged — no table, column or migration.
- API contract: the request-body `limit` on the Express services IS a request-contract change (a large body now gets a 413 instead of being parsed). It is recorded in `docs/systems/tasks.md` for `services/tasks-api` and in the service's own API contract, so a client that relied on an unbounded body learns about it in the same PR.
- Durable vs interim: pinning versions without the audit policy leaves the same raw-count treadmill; the policy is the durable part and is in this PR, not a follow-up.

## Data model / API contract changes

- Data model: NONE.
- API contract: the request-size limit per Express service (documented above). No response shape changes.

## Workflow, cron and skill changes

- CI: one audit job (or a documented manual gate) running `npm audit --omit=dev` in the production closure, per AC6.
- No agent workflow, cron or skill change.

## Test plan — AC-by-AC verification matrix

| AC | Verification | Layer |
|---|---|---|
| AC1 (`proxy-addr` pinned `>=2.0.8`) | `npm ls proxy-addr` shows `2.0.8+` in all four services' production closure; `npm audit --omit=dev` no longer reports GHSA-jqcg-44mw-7w3h. | dependency + audit |
| AC2 (`dompurify` `>=3.4.19` + sanitisation test) | `npm ls dompurify` shows the pinned version in `apps/tasks`; a test exercises the IN_PLACE and CUSTOM_ELEMENT_HANDLING shapes the advisories name. | unit |
| AC3 (`zod` `>=4.6.6` + bounded body) | `npm ls zod` shows the pinned version in `services/tasks-api` and `services/content-scheduler-api`; a request with an oversized body is rejected (413) instead of being parsed, verified by a route-level test. | integration |
| AC4 (`body-parser` `>=1.20.9` + explicit limits) | `npm ls body-parser` shows the pinned version; every Express service's body parser has an explicit, valid `limit` — asserted by a test that reads each service's app configuration, so a service added later without a limit fails. | integration + config test |
| AC5 (otel bump or explicit acceptance) | Either the pinned version is present in the closure, or the acceptance is written with its rationale and linked from the audit record. | dependency + docs |
| AC6 (production-dependency audit policy) | The policy is recorded in the repo's audit docs and the gate runs `npm audit --omit=dev`; the PR body shows the gate's output. | docs + CI |
| AC7 (unreachable findings classified) | The audit PR records the classification for all 86 production findings; the record is the deliverable and is reviewed, not asserted. | docs |

## Open questions and risks

- **Open:** whether `@opentelemetry/sdk-node` can go to `>=0.219.0` without a breaking change in the four services — resolved in the PR, or the finding is explicitly accepted with a rationale.
- **Risk:** a pin forces an indirect upgrade that breaks a service (e.g. express's own `body-parser` range). Mitigation: each service's suite is run in the same PR; the pins are separate commits so one can be reverted alone.
- **Risk:** the explicit `limit` rejects a legitimate large request from a client that used to succeed. Mitigation: the limit is set per service from the route's actual needs, the change is recorded in the API contract, and the clients of the affected routes are checked before the PR is opened.
- **Risk:** the audit gate turns CI red on transitive findings that are not reachable. Mitigation: the gate is scoped to the production closure and the reachability classification is recorded, so a finding that is genuinely unreachable is classified rather than merely suppressed.
