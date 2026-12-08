---
status: draft
task_id: 6f49fd94-ebf0-494c-a927-207b6f87bb22
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# GymTrack agent and telemetry endpoints on Fly

## Intent

Move the request-serving GymTrack agent-data endpoints and browser telemetry relay off Vercel serverless functions so the static GymTrack SPA can remain on Vercel without consuming the Vercel team's Edge/CDN request allowance for agent traffic and telemetry. Preserve the existing public API contracts and MCP behavior while consolidating agent authentication on the existing GymTrack MCP service.

## Task and delivery context

- **Task:** 6f49fd94-ebf0-494c-a927-207b6f87bb22
- **Task title:** Move GymTrack agent/telemetry endpoints off Vercel CDN onto Fly
- **Repository:** Stoffer-Industries/sindustries
- **Implementation branch:** task-6f49fd94-gymtrack-fly-migration
- **Worktree:** /Volumes/WD1/worktrees/quinn/task-6f49fd94-gymtrack-fly-migration
- **Source of truth:** task acceptance criteria, apps/gymtrack/SPEC.md, and current handler/service tests. This is a code task, so there is no separate product spec.
- **Clarification:** No clarification is needed before design: the task names the existing Fly service as target, requires the SPA to remain usable, and gives an explicit authentication decision. This design chooses OAuth-only validation and makes services/gymtrack-mcp the durable service boundary.

## Scope

### In scope

1. Add equivalent Fly-hosted routes for GET /api/agent/history, POST /api/agent/planned-workouts, GET /api/agent/exercises/:exerciseName/progression, and POST /api/telemetry.
2. Reuse the existing validation, OAuth identity resolution, data access, telemetry redaction/forwarding, and rate-limit behavior behind the Fly service.
3. Update the browser telemetry client to target Fly through a build-time public URL, retaining a same-origin development fallback.
4. Keep the GymTrack SPA static on Vercel; human-facing browser routes and auth UX remain unchanged.
5. Add endpoint-level rate limiting on relocated agent-data routes and preserve/strengthen telemetry limits.
6. Update configuration, public API documentation, tests, and deployment/readback evidence.

### Out of scope

- Replacing the GymTrack MCP OAuth protocol, consent UI, or token tables.
- Moving the static SPA or ordinary human browser traffic to Fly.
- Changing workout data schemas or ownership.
- Retaining the legacy static gymtrack_agent_api_keys credential path. The repository spec says OAuth is already the only credential path; stale legacy references are removed or updated.
- Changing telemetry payload semantics, Grafana tenancy, redaction policy, or dashboard queries except for the new relay origin.

## Ownership and architecture

### Durable source of truth

The durable source of truth is the GymTrack domain API boundary, owned by services/gymtrack-mcp. Workout data remains in GymTrack Supabase and is accessed by the service's existing service-role repository. Browser telemetry remains an observability integration owned by the GymTrack service boundary, with Grafana credentials server-side only.

This is a durable boundary rather than a Vercel-to-Fly shim: Fly is the native platform for request-serving APIs and the existing gymtrack-mcp deployment already owns GymTrack OAuth, MCP tools, health, and Supabase access. The static SPA keeps its independent Vercel deploy/rollback boundary.

### Service and data ownership

- services/gymtrack-mcp owns Fly routes, OAuth validation, route authorization, rate limits, telemetry relay, and server configuration.
- GymTrack Supabase owns workout, planned-workout, OAuth-client, consent, authorization-code, and token data. No new tables are expected.
- apps/gymtrack owns the browser UI and public build-time telemetry relay URL; it receives no service credentials.
- Grafana Cloud remains the external telemetry sink; Fly holds OTLP headers and the relay token.
- Vercel serves static assets only for this traffic class after cutover. No Vercel rewrite/proxy is used because that would retain quota-consuming requests.

### Public route and client contract

Fly exposes the same JSON and method contracts under /api/agent/* and /api/telemetry. The browser client uses a new public build variable (for example VITE_TELEMETRY_RELAY_URL) whose production value is the Fly origin plus /api/telemetry; development falls back to /api/telemetry. Agent consumers use the Fly origin directly. CORS is restricted to GymTrack web origins for browser telemetry and is not broadly enabled for bearer-protected agent routes.

### Authentication decision

Implement AC3 as OAuth-only. The existing apps/gymtrack/SPEC.md and MCP OAuth flow define the canonical token tables and scope model. Fly routes require history:read, workouts:write, and progression:read respectively. The resolved identity remains { user_id, consent_id, client_id, scope }; request parameters never override token ownership. Any legacy static-key imports/documentation are removed or updated. No migration is planned because the repository contract says the legacy path is already decommissioned.

### Rate limiting

Reuse createRateLimit with separate configurable limits for agent data and telemetry. Agent limits key on authenticated token/consent identity when available, with a safe pre-auth/IP fallback. Telemetry retains shared-token validation, payload caps, redaction, dedupe, and bounded forwarding, plus a Fly-process-safe limit that rejects abuse without blocking normal browser reporting. Limits and windows are environment-configurable and tested.

## Implementation plan

1. Extract or adapt apps/gymtrack/server/oauthAuth.js and agentData.js into service-owned code without duplicating auth/data semantics; preserve status and JSON shapes.
2. Add Express route adapters in services/gymtrack-mcp/src/app.js or a bounded route module for the three agent endpoints and telemetry relay.
3. Add route helpers for bearer parsing, scope checks, error mapping, CORS/origin handling, and rate limiting. Keep Supabase/Grafana credentials server-side.
4. Add the public relay URL to the GymTrack client and update .env.example, deployment configuration, README/SPEC references, and Fly secret/config documentation.
5. Add unit/integration tests for route contracts, OAuth scope/ownership, rate limits, telemetry redaction/forwarding, CORS, and failure behavior.
6. Deploy to a non-production Fly candidate, run authenticated MCP/REST smoke tests and browser telemetry E2E, then update production configuration only after evidence is captured.
7. Update apps/gymtrack/SPEC.md and the relevant durable observability/MCP system doc in the implementation PR if behavior descriptions change.

### .openclaw boundary

No .openclaw source changes are required. Production secret provisioning, Fly configuration, Vercel build variables, and deploy approval are operator-controlled. If a new secret or workflow change is needed, document the exact variable/path and route Quinn through task attention-owner state rather than writing protected state from the repo branch.

## Data and API contract changes

No database migration or new domain table is expected.

Existing agent responses remain: history 200 { workouts: [...] }; planned workouts 201 { plannedWorkoutId, setCount }; progression 200 { exerciseName, sets: [...] }; invalid requests 400; missing/invalid OAuth 401 with existing bearer challenge/JSON semantics; unsupported methods 405; and unexpected failures 500 without credential/provider-URL leakage.

Telemetry retains its accepted payload, authentication, redaction, size, dedupe, and best-effort semantics. Relay failure never blocks SPA rendering, navigation, sign-in, or sign-up.

## Acceptance-criteria verification matrix

| AC | Planned verification before implementation is complete |
| --- | --- |
| AC1 | Integration tests assert all four routes are served by the Fly Express app; deployment readback shows requests terminate at gymtrack-mcp.fly.dev, with no Vercel function/rewrite handling them. Production smoke calls each agent route and telemetry through Fly. |
| AC2 | Existing GymTrack Playwright smoke coverage remains green. A browser E2E proves login, navigation, workout rendering, and telemetry failure remain non-blocking; only the public relay URL changes. |
| AC3 | Tests prove each route accepts valid OAuth with its required scope and rejects missing, wrong-scope, revoked, and expired tokens; no legacy static-key path is accepted. apps/gymtrack/SPEC.md and API docs record OAuth-only behavior. |
| AC4 | Rate-limit tests cover every relocated agent route, per-identity isolation, pre-auth fallback, configured window/max, and 429 behavior. Fly smoke evidence shows the configured limits are active. |
| AC5 | Existing MCP tool tests remain green; authenticated E2E exercises plan workout, history, and progression with the same token and confirms ownership and response shapes. |

## Test plan

- services/gymtrack-mcp: route contract, auth/scope, CORS, rate-limit, telemetry redaction/forwarding, and error-path tests.
- apps/gymtrack: browser telemetry unit tests for absolute relay URL and non-blocking failures; existing telemetry Playwright suites run with the Fly relay base URL.
- Cross-service: disposable Supabase fixture or test doubles for OAuth token/consent and workout data; no real secrets.
- Deployment smoke: health, three authenticated agent routes, MCP initialize/tool call, and telemetry POST against Fly; verify Vercel static assets load and no agent/telemetry request reaches a Vercel function.

## Open questions and risks

1. Confirm the canonical Fly public origin and whether a versioned alias is needed. Default: existing gymtrack-mcp.fly.dev with unchanged paths.
2. Prefer a shared package only if it avoids semantic duplication without cross-runtime build burden; otherwise port tested logic into the service and remove the old serverless path in the same PR.
3. Confirm production GymTrack origin(s) before CORS. Default: production origin and local development only.
4. Measure cold-start latency with min_machines_running=0; adjust only if evidence requires it.
5. Rollback is a client-config revert plus Fly route disablement, without deleting Supabase data or OAuth rows. Keep old handlers/configuration until Fly evidence is accepted.

