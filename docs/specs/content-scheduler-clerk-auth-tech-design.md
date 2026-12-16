---
status: draft
task_id: 7f3ba2e1-9123-4f10-8ba3-90c63645f75d
product_spec: brain/tasks/specs/in-progress/content-scheduler-clerk-auth-2026-11-24.md
shipped_pr: null
shipped_date: null
---

# Clerk login for the Content Scheduler — Tech Design

## Links and delivery coordinates

- Product spec: `brain/tasks/specs/in-progress/content-scheduler-clerk-auth-2026-11-24.md` (Tom-approved through the task's structured `spec` approval)
- Task ID: `7f3ba2e1-9123-4f10-8ba3-90c63645f75d`
- Task title: `Clerk login for the Content Scheduler`
- Branch: `task-7f3ba2e1-content-scheduler-clerk-auth`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-7f3ba2e1-content-scheduler-clerk-auth`
- Primary repository: `Stoffer-Industries/sindustries`
- Product-spec repository: private OpenClaw workspace/brain repository (outside this repository)
- Predecessor designs:
  - `docs/specs/content-scheduler-auth-tech-design.md` — service credentials and the legacy browser-cookie seam
  - `docs/specs/mission-control-tasks-clerk-auth-tech-design.md` — shared Clerk identity and Mission Control shell gate; section 238 explicitly leaves Content Scheduler API privacy to an owner-specific design
- System references: `docs/systems/content-scheduler.md`, `docs/systems/mission-control.md`, and `docs/ARCHITECTURE.md`

## Product intent summary

The Content Scheduler browser surface must use the same Sindustries Clerk identity already used by Mission Control and Tasks. An anonymous browser must see no scheduler data. A signed-in but non-authorized Clerk subject must receive a clear not-authorized state and no scheduler data. An authorized person signs in once through the shared Clerk experience and then uses the Content Scheduler tab without another sign-in prompt.

This change must not replace or expose machine credentials. Existing agents, the CTO Craft importer, the publish worker, and other automation callers remain machine principals using their current service credentials or route-specific shared secrets. A browser Clerk token is never accepted as a worker/import identity, and client-controlled `x-actor`, request-body, email, or unverified JWT claims never select an actor.

The scheduling, approval, auto-post, X publishing, and data models do not change.

## Current-state gap

Mission Control is already protected by Clerk, but that shell gate is presentation policy rather than a Content Scheduler API authorization boundary. The browser client currently calls the dedicated Content Scheduler API cross-origin with `credentials: 'include'` and no bearer token. The API still resolves the legacy `tasks_api_session` cookie through a cross-schema read of `tasks_api."ApprovalSession"`, even though the Tasks Clerk cutover retired that browser-session model.

The scheduler's read routes are public, its browser mutations use the legacy cookie-or-service middleware, and service routes are mounted separately. Therefore a green Mission Control shell does not prove scheduler data is protected. The existing design intentionally deferred this work, and the sibling Mission Control/Tasks design names it as separate owner-specific scope.

## Ownership boundary check

- **Browser identity source of truth:** Clerk's verified issuer and immutable `sub`. Email is display metadata and never an authorization key. Content Scheduler reuses the existing Sindustries Clerk application and identity pool; it does not create a second Clerk application, user pool, or sign-up flow.
- **API-owned authorization resource:** `content-scheduler-api` owns its product allowlist as deployment configuration mapping Clerk `sub` to the scheduler actor. It independently verifies and authorizes every browser request before a route handler or Prisma query runs.
- **Database-backed domain data:** Content Scheduler items, approvals, threads, publish attempts, and scheduler state remain in the `content_scheduler` schema. No domain migration is required.
- **UI-local state:** Mission Control owns only loading, signed-out, authorized, forbidden, and retry presentation. Clerk owns browser session state and token refresh. The app never persists JWTs or machine credentials.
- **Shared package/cross-app contract:** the durable contract is Clerk issuer + exact authorized party + immutable subject, carried as a bearer JWT. Reuse the Tasks API authenticator shape in an app-local scheduler module for this bounded change. Extract a shared package only after a third API needs the exact contract; premature extraction would enlarge the security review without reducing this task's risk.
- **Workflow/cron/skill/OpenClaw boundary:** agents, cron jobs, skills, importers, and workers receive no Clerk token. They keep their current service bearer or route-specific secret. No OpenClaw workflow change is required.
- **Deployment boundary:** Clerk dashboard configuration, Fly/platform secrets, Vercel values, and live identity checks are operator-owned outside repository code. The repository records and validates the required contract.

The durable API-owned boundary is about as small as an interim proxy or browser shim, so this design implements it directly. Mission Control must not proxy scheduler requests through Tasks API, and CORS must not be treated as authentication.

## Deployed browser topology

### Hosts and request path

| Environment | Browser app | Content Scheduler API |
| --- | --- | --- |
| Staging | `https://mission-control.staging.sindustries.co.nz` | `https://content-scheduler-api.staging.sindustries.co.nz/api/v1` |
| Production | `https://mission-control.sindustries.co.nz` | `https://content-scheduler-api.sindustries.co.nz/api/v1` |

Content Scheduler is a native React tab inside Mission Control. It is **not an iframe**. The Tasks app is the iframe-based tab; its sandbox and `frame-ancestors` policy do not grant access to Content Scheduler. No new iframe origin, `postMessage` contract, sandbox capability, or CSP `frame-ancestors` entry is added here.

Mission Control's existing `ClerkProvider` and `AuthBoundary` establish the shared Sindustries session. Once the shell is authorized, the Content Scheduler client obtains a fresh token through the existing in-memory `getAccessToken()` seam and sends:

~~~http
Authorization: Bearer <Clerk session JWT>
Origin: https://mission-control.sindustries.co.nz
~~~

The API does not depend on a cross-subdomain app cookie. Remove `credentials: 'include'` from `contentSchedulerApi.js`; the Clerk-managed browser cookie remains private to Clerk/Mission Control session handling and is exchanged for a bearer JWT by Clerk's SDK. The API never reads `tasks_api_session`.

### CORS

For each environment, `CORS_ALLOWED_ORIGINS` contains only the matching exact Mission Control origin. The API:

- reflects `Access-Control-Allow-Origin` only for an exact configured origin;
- allows `Authorization` and `Content-Type` on preflight;
- varies on `Origin`;
- never uses a wildcard with credentials;
- leaves production preview domains untrusted;
- answers `OPTIONS` without reading scheduler data.

Because browser API authentication is bearer-based, `Access-Control-Allow-Credentials` is not required for the new contract and should be removed unless a separately documented caller still needs it. CORS refusal and authentication refusal are tested independently: CORS protects browsers; the bearer boundary protects the service from every client.

## Authentication and authorization contract

### Principal resolution

Add `services/content-scheduler-api/src/middleware/authenticate.ts`, patterned after the shipped Tasks API authenticator.

1. Parse `Authorization: Bearer <token>`. Missing bearer returns `401 AUTH_REQUIRED`.
2. Compare the token in constant time against `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS`. An exact match returns the unchanged service actor and a distinct `kind: 'service'` principal.
3. Otherwise verify it as a Clerk session JWT with `@clerk/backend`: signature, expiry/not-before, exact configured issuer, and exact `azp`/authorized party for the current environment.
4. Resolve the verified immutable `sub` through `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS`. A match returns `{ kind: 'clerk_session', actor, clerkUserId }`.
5. A valid Clerk token for a non-allowlisted subject returns `403 AUTH_FORBIDDEN`. Invalid, expired, wrong-issuer, wrong-party, malformed, or missing tokens return the same sanitized `401 AUTH_REQUIRED` envelope.
6. Populate `req.user` once and reuse it. The actor is never taken from `x-actor`, email, a request body, or unverified claims.

Service matching happens before Clerk verification to preserve current opaque service tokens byte-for-byte and to avoid sending machine credentials to Clerk verification. Principal kinds remain distinct throughout the request so a browser token cannot acquire service-only capabilities.

Refactor `requireAuth.ts` to delegate to this resolver. Delete cookie parsing, token hashing for `tasks_api_session`, the cross-schema `ApprovalSession` query, and the `browser_session` principal kind.

### Content Scheduler-specific server configuration

Add and validate:

- `CLERK_JWT_KEY` or `CLERK_SECRET_KEY` — prefer the offline JWT key when provisioned;
- `CONTENT_SCHEDULER_API_CLERK_ISSUER`;
- `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS='[{"clerkUserId":"user_...","actor":"Tom"}]'`;
- `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES` — comma-separated exact Mission Control origins;
- existing `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS` — unchanged.

The scheduler owns separate names rather than reading Tasks API configuration. Provisioning may derive both allowlists from the same approved operator input, but each service validates its own contract and can revoke access independently.

In production, boot fails when verification material, issuer, authorized parties, or the user mapping is absent or malformed; authorized parties must be exact HTTPS origins. Development/test fixtures may supply deterministic values. No secret or user identifier is printed on validation failure.

### Route matrix

Route ordering is security-significant. Register public probes and `OPTIONS`, then route-specific machine endpoints, then the Clerk-or-service browser gate, then browser routers. A blanket gate must not shadow a route that owns a different machine credential.

| Surface | Accepted principal | Result |
| --- | --- | --- |
| `GET /health`, `GET /api/v1/health`, `OPTIONS` | Public | Minimal liveness only; no item IDs, queue state, approval data, or credential facts |
| `GET /api/v1/auth/principal` | Clerk or scheduler service bearer | Returns only the caller's own actor and principal kind |
| Browser item reads, `today-status`, create/edit/approve/unapprove/remove/reorder/posted-url | Clerk or scheduler service bearer | Auth before Prisma; verified actor is authoritative |
| Browser manual publish | Clerk or scheduler service bearer | New explicit browser command that calls the existing publish service as `manual` |
| `POST /content-scheduler/items/:id/publish` and `retry-publish` worker paths | Existing `x-actor-secret` | Contract and caller headers stay unchanged; Clerk bearer alone is rejected |
| `POST /content-scheduler/imports/cto-craft` | Existing `x-content-ingest-secret` | Contract and caller headers stay unchanged; Clerk bearer alone is rejected |
| Auto-post diagnostics/reconciliation | Scheduler service bearer | Data-bearing health/items and reconcile are not public browser reads |
| Generic `/x/tweets/**` automation surface | Existing owning contract; no Clerk widening | Separate service boundary; this task neither turns it browser-facing nor treats a Clerk token as X-publishing authority |

The existing `/items/:id/publish` path is worker/service-owned and currently shadows the browser gate. Do not broaden it to accept Clerk credentials. Add a separate browser route such as `POST /content-scheduler/items/:id/manual-publish`, update Mission Control's `publishItem` client to use it, and reuse the same domain publishing service. That keeps worker automation unchanged and makes the browser/service boundary reviewable.

Production route-specific shared secrets must be required by production configuration; the current “unset means pass-through” behavior remains available only in explicit development/test modes. This prevents a missing production secret from silently opening a service route.

## Browser flow and unauthorized UX

1. Mission Control loads under its existing Clerk boundary. Before Clerk and Tasks/Mission Control authorization complete, the Content Scheduler tab does not mount and makes no requests.
2. A signed-out visitor is redirected to the existing shared Sindustries sign-in URL with no sign-up CTA.
3. When the user opens Content Scheduler, the tab calls the scheduler's `GET /api/v1/auth/principal` with a fresh Clerk token before loading items.
4. `200` permits scheduler queries. `403` renders a tab-local “Not authorized” state and mounts no scheduler calendar or composer. `401` triggers the fail-closed authentication error/retry state; it never falls back to public reads.
5. Every subsequent scheduler API request obtains a fresh token through `getAccessToken()` and sends it in `Authorization`. A token-acquisition failure performs no fetch.
6. Signing out clears the existing in-memory token getter. No scheduler JWT is stored in localStorage, sessionStorage, app cookies, or application state.

Mission Control's Tasks authorization and Content Scheduler authorization are intentionally separate. A subject may be allowed into the shell and still receive a scheduler `403`; provisioning tests make intended allowlist parity explicit rather than relying on it accidentally.

## Fail-closed behavior and observability

Authentication and authorization run before handlers and Prisma. On failure:

- `401 AUTH_REQUIRED` for missing, invalid, expired, wrong-issuer, or wrong-party credentials;
- `403 AUTH_FORBIDDEN` for a verified but non-allowlisted Clerk subject;
- no content item, body, approval, publish-attempt, queue, or actor data in the response;
- no automatic retry under a service identity;
- no fallback to legacy cookies or public reads.

Emit sanitized structured auth-failure events or counters with route template, method, status, reason category, environment, request/correlation ID, and principal kind only when known. Never log bearer values, cookies, raw Clerk claims, full Clerk user IDs, service tokens, item content, approval data, or route secrets. Health remains public but reports only service/database liveness and deployed revision.

## Implementation plan and file/module scope

### 1. Content Scheduler API authenticator

- `services/content-scheduler-api/package.json` and root lockfile: add the same supported `@clerk/backend` major used by Tasks API.
- `src/config/env.ts`: add strict Clerk verification, issuer, allowlist, and exact-party schemas; add production fail-closed constraints and redaction coverage.
- `src/middleware/authenticate.ts` (new): service-first bearer resolution, Clerk verification, allowlist mapping, normalized principals, and sanitized errors.
- `src/middleware/requireAuth.ts`: delegate to the resolver; remove the Tasks database cookie lookup and legacy `browser_session` principal.
- `src/app.ts`: enforce the route matrix and exact-origin CORS before router/Prisma execution; retain public probes and route-specific machine endpoints in the correct order.
- `src/routes/contentSchedulerService.ts`: keep worker/import secrets service-only and extract/reuse domain publish handlers for the explicit browser manual-publish route.
- `src/routes/contentSchedulerAutoPost.ts`: protect diagnostics and reconciliation with the appropriate service principal; reduce any public liveness response to non-sensitive health only.
- Tests: verifier adapter, allowlist, wrong-party/issuer/expiry, no-Prisma-on-failure, route ordering, CORS, principal probe, manual-versus-worker publish, service-credential compatibility, and sanitized observability.

### 2. Mission Control bearer client and UX

- `apps/mission-control/src/contentSchedulerApi.js`: import `getAccessToken`, add a fresh bearer to every browser request, remove cookie reliance, and switch manual publish to the browser-specific route.
- `apps/mission-control/src/contentSchedulerApi.test.js`: assert all browser methods carry bearer, no fetch occurs without a token, credentials are not included, and `401/403` preserve structured errors.
- `apps/mission-control/src/tabs/useContentScheduler.js` and Content Scheduler tab components: run the scheduler principal probe before data fetch, clear stale data on auth failure, and render clear forbidden/error states.
- Component/E2E tests: signed-out, authorized, forbidden, cross-origin bearer, and no-second-prompt flows.

Mission Control already owns `@clerk/react`, its provider, publishable key, and shared sign-in URL. Do not add a second provider, Clerk application, or frontend secret.

### 3. Deployment contract

- `infra/cloud/platform/platform-services.mjs`: map the scheduler Clerk variables into the child process.
- `infra/cloud/platform/platform-environments.mjs`: define staging/production secret sources and exact authorized parties.
- `infra/cloud/platform/platform-provision-secrets.mjs` plus tests: provision verification material and authorized users without logging values.
- `infra/cloud/platform/render-fly-config.mjs`, generated Fly config/overlay contracts, and tests: carry exact origins and fail when production inputs are absent.
- `infra/cloud/env/platform.env.example` and `infra/cloud/env/content-scheduler-api.env.example`: document names and ownership.
- `infra/cloud/vercel-env-matrix.json`: no new Clerk system; verify the existing Mission Control publishable key/sign-in contract and scheduler API base URL remain paired by environment.
- The Clerk `azp` check is the ENVIRONMENT SEPARATOR. The authorized-parties
  list is derived per environment from that environment's own Mission Control
  origin, so a staging-origin token is rejected by the production scheduler
  even when both environments share one Clerk instance and therefore one
  issuer. A shared issuer is survivable rather than fatal.
- Because the authorized parties are DERIVED from
  `corsAllowedOrigins.contentSchedulerApi`, that allow-list is now
  AUTHORIZATION-RELEVANT, not only a transport list: adding an origin to it
  also widens the set of `azp` values the scheduler accepts. An edit to that
  list is a security change and must be reviewed as one.

### 4. Shipped documentation

In the implementation PR:

- mark this design `shipped` with PR/date AFTER the delivery PR merges, in
  its own commit — the post-merge marker convention (the conditional-reads
  design set its marker in a separate commit after #1235 merged). The marker
  does not ship inside the delivery PR: `main` must not carry
  `status: shipped, shipped_pr: <n>` for a delivery whose acceptance evidence
  does not exist yet.
- update `docs/systems/content-scheduler.md` from public reads/legacy cookie auth to Clerk bearer + service principals;
- update `docs/systems/mission-control.md` to record the native-tab, cross-origin bearer topology;
- update `apps/mission-control/SPEC.md` with signed-out, forbidden, and authorized Content Scheduler flows plus E2E links.

## Data model and API contract changes

No database migration is required.

| Request | Response |
| --- | --- |
| Browser data request without bearer | `401 AUTH_REQUIRED` before Prisma |
| Invalid/expired/wrong-party/wrong-issuer bearer | `401 AUTH_REQUIRED` before Prisma |
| Valid Clerk JWT, subject not allowlisted | `403 AUTH_FORBIDDEN` before Prisma |
| Valid allowlisted Clerk JWT | Existing data/command result; actor comes from configured subject mapping |
| Valid scheduler service bearer | Existing service behavior and actor preserved |
| Clerk JWT on worker/import route | Rejected; no service-principal fallback |
| Valid route-specific worker/import secret | Existing behavior preserved |
| `GET /api/v1/auth/principal` | Existing `{ actor, kind }` response for the caller only |

The browser request contract changes from implicit cookie to `Authorization: Bearer <Clerk JWT>`. The legacy `tasks_api_session` cookie is no longer a scheduler credential.

## Rollout and rollback

1. Land code and contract tests.
2. Provision staging Clerk verification material, scheduler allowlist, exact Mission Control party, CORS origin, and existing service/shared-secret credentials.
3. Before browser promotion, prove every registered service bearer and each route-specific importer/worker secret against staging. Prove Clerk tokens cannot call service-only endpoints.
4. Deploy the protected staging API, then Mission Control, in one coordinated window. An old browser build fails closed during the interval; it must never recover through public reads.
5. Run the staging cross-origin browser matrix, including signed-out, allowed, forbidden, manual publish against the fake/staging X client, and one reversible scheduler mutation.
6. Provision and verify production values, deploy API then Mission Control, and repeat safe smoke checks. Record deployed revision identity for both surfaces.
7. Roll back API and Mission Control together to their paired releases. Never reopen reads, restore the legacy cookie path, or disable auth to recover a frontend mismatch.

## Acceptance-criterion verification matrix

| AC | Planned verification |
| --- | --- |
| AC1 | API integration tests call list, today-status, representative read/write, and data-bearing auto-post routes without a token and assert `401 AUTH_REQUIRED` before handlers/Prisma. Mission Control component/E2E proves a clean signed-out browser redirects before the Content Scheduler tab mounts or fetches. |
| AC2 | Config/unit tests pin the existing Clerk application/key family and prohibit email authorization or sign-up UI. Staging browser evidence signs in with the existing Sindustries identity and opens Content Scheduler without creating a second identity. |
| AC3 | API tests use a valid JWT for a non-allowlisted `sub` and assert `403 AUTH_FORBIDDEN` on reads and writes with no data. Tab component/E2E renders “Not authorized,” clears stale content, and never mounts the calendar/composer. |
| AC4 | Unit tests prove every browser request obtains a fresh token and sends `Authorization`; exact-origin CORS/preflight tests cover staging and production pairs. Deployed staging evidence signs into Mission Control once, opens the native Content Scheduler tab, performs a read and reversible mutation, and observes no second prompt. This is a cross-subdomain bearer/CORS test, not an iframe-cookie test. |
| AC5 | Contract tests exercise the current scheduler service bearer, CTO Craft ingest secret, worker publish/retry secret, and automation clients without new flags or headers. They assert service actor behavior remains identical, Clerk tokens fail on service-only routes, browser `x-actor` cannot override either principal, and the separate browser manual-publish command uses only the verified human actor. |
| AC6 | Invalid, malformed, expired, wrong-issuer, wrong-party credentials and unauthorized subjects produce sanitized `401/403`, no Prisma access, and no content/approval fields. Tests capture structured failure events or counters without tokens, claims, content, or PII; staging smoke correlates a deliberate failure with scheduler boundary telemetry. |

User-visible browser flows use component and deployed E2E coverage. Clerk anti-bot or testing-token policy may prevent fully automated sign-in against custom domains; if so, record the exact blocker and run the same staging matrix manually in Chromium and WebKit. Localhost-only evidence cannot satisfy AC4.

## Risks and resolved decisions

1. **Manual publish currently collides with a worker route.** Resolve by adding a distinct browser manual-publish command and retaining the worker path and secret unchanged. Do not make a Clerk token a worker credential.
2. **Shell authorization can differ from scheduler authorization.** This is deliberate service ownership. Provisioning tests should normally keep Tom's mapping aligned, while the tab handles a real scheduler `403`.
3. **Current cookie design crosses a database boundary.** Delete it rather than retaining two browser identity sources.
4. **Production route secrets are optional in current code.** Make missing production secrets a boot error for service-only routes; retain pass-through only in explicit dev/test configuration.
5. **Auxiliary auto-post routes currently expose operational data and mutations.** Protect data and reconcile routes. If a public liveness endpoint is required, split it to a minimal non-sensitive response.
6. **Generic `/x/tweets/**` has a separate automation security history.** This task must not widen it to Clerk or claim it is covered. Any remaining credential gap stays separately tracked; it cannot justify leaving scheduler data public.
7. **No standalone Scheduler SPA exists.** AC1's redirect is owned by Mission Control. Direct unauthenticated API calls return JSON `401`, not an HTML redirect.
8. **Deployed Clerk topology must be proven live.** Current Mission Control relies on same-root-domain Clerk behavior rather than the older explicit satellite draft. Staging evidence must validate the current production-shaped configuration, not localhost assumptions.
9. **Observability can leak identity or content if implemented casually.** Log categories and request IDs, not credentials, claims, full subjects, item data, or approval data.
10. **Coordinated rollout creates a short fail-closed window.** This is acceptable and safer than compatibility fallbacks; paired rollback releases are required.
